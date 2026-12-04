# Lane's nc.exe shim for the agy-cli plugin

The `agy-cli` plugin starts `agy` with a private `nc` first on PATH and expects
that program to be the bridge's MCP server on stdio. On Windows it cannot run
the plugin's `nc.cmd` fallback, and its own fallback builds `nc.exe` with Bun.
Magpie ships Bun as its plugin host; Lane is an Electron app, so it ships this
small prebuilt shim instead and sets `AGY_BRIDGE_NC_EXE` for the plugin.

- `nc-shim.cs` — Lane's source, MIT (the repository's `LICENSE`).
- `nc.exe` — compiled from that source with the Windows .NET Framework 4.x
  compiler that ships with Windows:

  ```
  %WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:winexe ^
    /out:nc.exe /r:System.Web.Extensions.dll nc-shim.cs
  ```

- `nc.exe` SHA-256: `6ec096392460410761df7dafad22a13eadc4227dd60cc4fcfb483f3042cd7a47`
- `nc-shim.cs` SHA-256: `e0b38a349ae8f23dc4e392b00576e18a40940f902073717254716888006ec77d`

It implements the same newline-delimited JSON-RPC surface as the plugin's
`mcp-server.mjs`: `initialize`, `tools/list`, `tools/call`, `ping`,
`notifications/initialized`, `notifications/cancelled`, and a watch connection
that turns the plugin's `tools_changed` event into
`notifications/tools/list_changed`. All conversations and tool calls still go
through the plugin's own control port; this file only carries them between
`agy` and that port.

No third-party runtime is bundled: .NET Framework 4.x is a Windows component.
