// Lane's Windows nc.exe for the agy-cli bridge.
//
// The agy-cli plugin starts agy with `nc` first on PATH and expects that
// program to be the bridge's MCP server on stdio. On Windows a .cmd cannot be
// executed by agy, and the plugin's own fallback builds nc.exe with Bun, which
// Lane does not ship. This program is that server: the same JSON-RPC surface
// as the plugin's mcp-server.mjs, but compiled as a tiny .NET Framework
// Windows executable so Lane can run it without Bun.
//
// Protocol: newline-delimited JSON-RPC 2.0 on stdin/stdout, MCP methods
// initialize, tools/list, tools/call, ping; a long-lived watch connection to
// the plugin's control port for tools/list_changed.
//
// Build (64-bit Windows, .NET Framework 4.x, no SDK needed):
//   %WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:winexe ^
//     /out:nc.exe /r:System.Web.Extensions.dll nc-shim.cs
//
// Compiled binary: vendor/lane-nc/nc.exe. See NOTICE.md.

using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal static class NcShim
{
    private const string ProtocolVersion = "2025-11-25";
    private const int MaxMessageBytes = 16 * 1024 * 1024;

    private static readonly object OutLock = new object();
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer
    {
        MaxJsonLength = int.MaxValue,
        RecursionLimit = 512
    };

    private static int controlPort;
    private static string controlToken = "";
    private static bool controlConfigured;
    private static bool inputClosed;

    private static StreamWriter output;
    private static TcpClient watchClient;
    private static readonly object PendingLock = new object();
    private static readonly Dictionary<string, TcpClient> PendingCalls = new Dictionary<string, TcpClient>();
    private static readonly HashSet<string> CancelledCalls = new HashSet<string>();

    private static int Main(string[] args)
    {
        controlToken = Environment.GetEnvironmentVariable("AGY_BRIDGE_TOKEN") ?? "";
        int port;
        controlConfigured = int.TryParse(Environment.GetEnvironmentVariable("AGY_BRIDGE_CONTROL_PORT"),
            NumberStyles.Integer, CultureInfo.InvariantCulture, out port)
            && port >= 1 && port <= 65535
            && controlToken.Length > 0;
        if (controlConfigured) controlPort = port;

        output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
        try
        {
            using (var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false)))
            {
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (line.Length > 0 && line[line.Length - 1] == '\r') line = line.Substring(0, line.Length - 1);
                    if (line.Trim().Length == 0) continue;
                    HandleLine(line);
                }
            }
        }
        finally
        {
            CloseAll();
        }
        return 0;
    }

    private static void CloseAll()
    {
        inputClosed = true;
        lock (PendingLock)
        {
            foreach (var client in PendingCalls.Values) { try { client.Close(); } catch { } }
            PendingCalls.Clear();
        }
        if (watchClient != null) { try { watchClient.Close(); } catch { } watchClient = null; }
    }

    private static void Send(Dictionary<string, object> message)
    {
        if (inputClosed) return;
        string text;
        try { text = Json.Serialize(message); } catch { return; }
        lock (OutLock)
        {
            try
            {
                output.Write(text);
                output.Write('\n');
                output.Flush();
            }
            catch
            {
                inputClosed = true;
            }
        }
    }

    private static void SendResult(object id, object result)
    {
        Send(new Dictionary<string, object> { { "jsonrpc", "2.0" }, { "id", id }, { "result", result } });
    }

    private static void SendError(object id, int code, string message)
    {
        Send(new Dictionary<string, object>
        {
            { "jsonrpc", "2.0" },
            { "id", id },
            { "error", new Dictionary<string, object> { { "code", code }, { "message", message } } }
        });
    }

    private static string Str(Dictionary<string, object> value, string key)
    {
        object item;
        return value != null && value.TryGetValue(key, out item) && item != null
            ? Convert.ToString(item, CultureInfo.InvariantCulture)
            : "";
    }

    private static bool IsValidId(object id)
    {
        return id == null || id is string || id is int || id is long || id is decimal || id is double;
    }

    private static string KeyOf(object id)
    {
        return Convert.ToString(id, CultureInfo.InvariantCulture) ?? "";
    }

    private static Dictionary<string, object> ControlRequest(Dictionary<string, object> payload, string key = null, bool cancellable = false)
    {
        if (!controlConfigured) return null;
        payload["token"] = controlToken;
        var client = new TcpClient();
        try
        {
            client.Connect("127.0.0.1", controlPort);
        }
        catch
        {
            try { client.Close(); } catch { }
            return null;
        }
        try
        {
            if (cancellable && key != null)
            {
                lock (PendingLock)
                {
                    PendingCalls[key] = client;
                    CancelledCalls.Remove(key);
                }
            }
            using (var stream = client.GetStream())
            using (var writer = new StreamWriter(stream, new UTF8Encoding(false)) { AutoFlush = true })
            using (var reader = new StreamReader(stream, new UTF8Encoding(false)))
            {
                writer.WriteLine(Json.Serialize(payload));
                var line = reader.ReadLine();
                if (line == null) return null;
                var parsed = Json.DeserializeObject(line) as Dictionary<string, object>;
                if (parsed == null) return null;
                object error;
                if (parsed.TryGetValue("error", out error))
                {
                    var errorObject = error as Dictionary<string, object>;
                    if (errorObject == null) return null;
                    object code, message;
                    if (!errorObject.TryGetValue("code", out code) || !errorObject.TryGetValue("message", out message)) return null;
                    return new Dictionary<string, object>
                    {
                        { "error", new Dictionary<string, object> {
                            { "code", Convert.ToInt32(code, CultureInfo.InvariantCulture) },
                            { "message", Convert.ToString(message, CultureInfo.InvariantCulture) } } }
                    };
                }
                object result;
                if (!parsed.TryGetValue("result", out result)) return null;
                return new Dictionary<string, object> { { "result", result } };
            }
        }
        catch
        {
            return null;
        }
        finally
        {
            if (cancellable && key != null)
            {
                lock (PendingLock) PendingCalls.Remove(key);
            }
            try { client.Close(); } catch { }
        }
    }

    private static void StartWatch()
    {
        if (!controlConfigured || watchClient != null) return;
        var client = new TcpClient();
        try
        {
            client.Connect("127.0.0.1", controlPort);
        }
        catch
        {
            try { client.Close(); } catch { }
            return;
        }
        watchClient = client;
        try
        {
            var stream = client.GetStream();
            var writer = new StreamWriter(stream, new UTF8Encoding(false)) { AutoFlush = true };
            writer.WriteLine(Json.Serialize(new Dictionary<string, object> { { "token", controlToken }, { "kind", "watch" } }));
            Task.Run(() =>
            {
                try
                {
                    using (var reader = new StreamReader(stream, new UTF8Encoding(false)))
                    {
                        string line;
                        while ((line = reader.ReadLine()) != null)
                        {
                            if (line.Contains("\"tools_changed\""))
                            {
                                Send(new Dictionary<string, object>
                                {
                                    { "jsonrpc", "2.0" },
                                    { "method", "notifications/tools/list_changed" }
                                });
                            }
                        }
                    }
                }
                catch { }
                finally
                {
                    if (watchClient == client) watchClient = null;
                    try { client.Close(); } catch { }
                }
            });
        }
        catch
        {
            if (watchClient == client) watchClient = null;
            try { client.Close(); } catch { }
        }
    }

    private static void CancelCall(Dictionary<string, object> message)
    {
        var parameters = message.ContainsKey("params") ? message["params"] as Dictionary<string, object> : null;
        if (parameters == null) return;
        object requestId;
        if (!parameters.TryGetValue("requestId", out requestId)) return;
        var key = KeyOf(requestId);
        lock (PendingLock)
        {
            TcpClient client;
            if (PendingCalls.TryGetValue(key, out client))
            {
                CancelledCalls.Add(key);
                try { client.Close(); } catch { }
            }
        }
    }

    private static void HandleLine(string line)
    {
        object parsed;
        try
        {
            parsed = Json.DeserializeObject(line);
        }
        catch
        {
            SendError(null, -32700, "Parse error");
            return;
        }
        var message = parsed as Dictionary<string, object>;
        if (message == null || Str(message, "jsonrpc") != "2.0" || !(message.ContainsKey("method") && message["method"] is string)
            || (message.ContainsKey("id") && !IsValidId(message["id"])))
        {
            SendError(null, -32600, "Invalid Request");
            return;
        }
        Dispatch(message);
    }

    private static void Dispatch(Dictionary<string, object> message)
    {
        var method = (string)message["method"];
        var hasId = message.ContainsKey("id");
        var id = hasId ? message["id"] : null;
        var parameters = message.ContainsKey("params") ? message["params"] as Dictionary<string, object> : null;

        switch (method)
        {
            case "server/discover":
                if (hasId) SendError(id, -32601, "Method not found");
                return;
            case "initialize":
                if (!hasId) return;
                {
                    var requested = parameters != null ? Str(parameters, "protocolVersion") : "";
                    if (requested.Length == 0) requested = ProtocolVersion;
                    SendResult(id, new Dictionary<string, object>
                    {
                        { "protocolVersion", requested },
                        { "capabilities", new Dictionary<string, object> {
                            { "tools", new Dictionary<string, object> { { "listChanged", true } } } } },
                        { "serverInfo", new Dictionary<string, object> {
                            { "name", "opencode-agy-cli-auth" }, { "version", "0.1.0" } } }
                    });
                }
                return;
            case "notifications/initialized":
                StartWatch();
                return;
            case "notifications/cancelled":
                CancelCall(message);
                return;
            case "ping":
                if (hasId) SendResult(id, new Dictionary<string, object>());
                return;
            case "tools/list":
                StartWatch();
                Task.Run(() =>
                {
                    var outcome = ControlRequest(new Dictionary<string, object> { { "kind", "list" } });
                    if (inputClosed || !hasId) return;
                    if (outcome == null) { SendError(id, -32603, "Bridge control channel failure"); return; }
                    object error;
                    if (outcome.TryGetValue("error", out error)) { Send((Dictionary<string, object>)error); return; }
                    SendResult(id, outcome["result"]);
                });
                return;
            case "tools/call":
                CallTool(message, parameters, id, hasId);
                return;
            default:
                if (hasId) SendError(id, -32601, "Method not found");
                return;
        }
    }

    private static void CallTool(Dictionary<string, object> message, Dictionary<string, object> parameters, object id, bool hasId)
    {
        if (parameters == null || !(parameters.ContainsKey("name") && parameters["name"] is string)
            || ((string)parameters["name"]).Length == 0
            || (parameters.ContainsKey("arguments") && parameters["arguments"] != null
                && !(parameters["arguments"] is Dictionary<string, object>)))
        {
            if (hasId) SendError(id, -32602, "Invalid params");
            return;
        }
        if (!controlConfigured)
        {
            if (hasId) SendError(id, -32603, "Bridge control channel is not configured");
            return;
        }
        var key = hasId ? KeyOf(id) : null;
        if (hasId)
        {
            lock (PendingLock)
            {
                if (PendingCalls.ContainsKey(key))
                {
                    SendError(id, -32600, "Duplicate request id");
                    return;
                }
            }
        }
        var payload = new Dictionary<string, object>
        {
            { "kind", "call" },
            { "name", parameters["name"] },
            { "arguments", parameters.ContainsKey("arguments") && parameters["arguments"] != null ? parameters["arguments"] : new Dictionary<string, object>() },
            { "meta", parameters.ContainsKey("_meta") && parameters["_meta"] != null ? parameters["_meta"] : new Dictionary<string, object>() }
        };
        Task.Run(() =>
        {
            var outcome = ControlRequest(payload, key, hasId);
            bool cancelled;
            lock (PendingLock)
            {
                cancelled = hasId && CancelledCalls.Remove(key);
            }
            if (inputClosed || cancelled || !hasId) return;
            if (outcome == null) { SendError(id, -32603, "Bridge control channel failure"); return; }
            object error;
            if (outcome.TryGetValue("error", out error)) { Send(new Dictionary<string, object> { { "jsonrpc", "2.0" }, { "id", id }, { "error", error } }); return; }
            SendResult(id, outcome["result"]);
        });
    }
}
