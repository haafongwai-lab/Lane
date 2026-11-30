import fs from "node:fs/promises";
import path from "node:path";
import { dataDir } from "./config.js";
import { parsePid, processAlive } from "./pid.js";

// The pid rules — pid 0 is nobody, an empty or half-written file names no
// owner — live in pid.js so the seat check and the file locks answer them the
// same way. A released build once refused to start with "pid 0 owns the data
// directory", and the same defect later wedged the accounts lock, because the
// two checks were two copies.

// The seat carries a heartbeat: the owner touches the file every minute, so a
// seat that names a live pid but has not been touched for this long belongs
// to no one. Windows recycles pids, and whatever process inherits a crashed
// owner's pid never heartbeats — without the freshness check it could hold
// the seat forever. Ten minutes tolerates a machine sleeping through beats.
const SEAT_STALE_MS = 10 * 60 * 1000;
const SEAT_HEARTBEAT_MS = 60 * 1000;

const heartbeats = new Map();

/** Whether the seat still names this process. */
async function seatNamesUs(file) {
  const current = parsePid(await fs.readFile(file, "utf8").catch(() => ""));
  return current === process.pid;
}

/**
 * Touch the seat, but only while it is still ours.
 *
 * The heartbeat used to `utimes` the file unconditionally. Once another process
 * has taken the seat over, that is worse than useless: it keeps the *new* owner's
 * claim looking freshly heartbeated on behalf of a process that no longer serves
 * it, so a third start is refused after the real owner died, and this one keeps
 * serving while believing it owns a seat that names someone else. A lost seat
 * therefore stops the heartbeat instead of propping it up.
 */
async function refreshHeartbeat(file) {
  if (!(await seatNamesUs(file))) {
    stopHeartbeat(file);
    return false;
  }
  await fs.utimes(file, new Date(), new Date()).catch(() => {});
  return true;
}

/**
 * Re-assert the seat right now — on a system resume, a laptop that slept past
 * SEAT_STALE_MS would otherwise leave the claim looking abandoned until the next
 * minute's beat, and a start in that window takes the seat from a process that
 * is alive and about to keep writing the journal.
 */
export async function refreshSeat(env = process.env) {
  return refreshHeartbeat(path.join(dataDir(env), "lane.pid"));
}

function startHeartbeat(file) {
  stopHeartbeat(file);
  // A touch, not a rewrite: the claim's content stays, only its freshness
  // moves. unref'd, so the timer never holds the process open.
  const timer = setInterval(() => {
    refreshHeartbeat(file).catch(() => {});
  }, SEAT_HEARTBEAT_MS);
  timer.unref?.();
  heartbeats.set(file, timer);
}

function stopHeartbeat(file) {
  const timer = heartbeats.get(file);
  if (timer) clearInterval(timer);
  heartbeats.delete(file);
}

async function seatAgeMs(file) {
  try {
    const { mtimeMs } = await fs.stat(file);
    return Date.now() - mtimeMs;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * The gateway seat of a data directory, held in lane.pid. Both owners — the
 * desktop app and `lane serve` — claim through here: the health probe can
 * only see a gateway on the same address, so without this check a second
 * owner on another port would race the first for the journal, each save
 * overwriting the other's rows.
 *
 * The claim itself is an atomic create: 'wx' makes the filesystem pick the
 * winner between processes starting in parallel, where the old
 * check-then-rename let both pass the alive check and the second rename
 * silently stole the seat. Returns `{ claimed: false, owner }` when a live,
 * heartbeating process holds the seat; a dead owner's stale file, a seat
 * gone quiet, an empty one, or no file at all are taken over.
 */
export async function claimOwnership(env = process.env) {
  const root = dataDir(env);
  const file = path.join(root, "lane.pid");
  await fs.mkdir(root, { recursive: true });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      // Create the seat only once its full content is ready. Writing the pid
      // into the wx-created file in a second step left a window in which a
      // loser read a partial (but parseable) pid — a digit or two — and could
      // misjudge the winner's live claim as stale and rename it aside while
      // the winner was still writing. Build the complete buffer first, then
      // create-then-rename so a reader sees either no seat or a whole one.
      const stamp = `${process.pid} ${Date.now()}`;
      const temp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(temp, stamp, { encoding: "utf8", mode: 0o600 });
      try {
        await fs.link(temp, file);
      } catch (error) {
        // A hard link is atomic but not universal: exFAT/FAT32, some network
        // volumes and restricted ACLs refuse it with EPERM/ENOSYS/EOPNOTSUPP.
        // On those volumes create the seat directly with an exclusive open,
        // writing the already-complete stamp in one shot so a reader still
        // sees either no seat or a whole one. EEXIST is the normal "someone
        // won" race and falls through to the liveness check below.
        if (!["EPERM", "ENOSYS", "EOPNOTSUPP", "EXDEV"].includes(error?.code)) throw error;
        const handle = await fs.open(file, "wx", 0o600);
        try {
          await handle.writeFile(stamp, "utf8");
        } finally {
          await handle.close();
        }
      } finally {
        await fs.rm(temp, { force: true }).catch(() => {});
      }
      startHeartbeat(file);
      return { claimed: true, owner: 0 };
    } catch (error) {
      // Any other failure — a locked directory, a full disk — is not ours to
      // paper over; only "someone else got there first" falls through to the
      // liveness check below.
      if (error?.code !== "EEXIST") throw error;
    }
    let current = parsePid(await fs.readFile(file, "utf8").catch(() => ""));
    // A winner creates the file with `wx` and only then writes the pid. A
    // simultaneous loser can observe that tiny empty window; give the winner
    // one beat to finish instead of renaming its seat out from under it.
    if (Number.isNaN(current) && await seatAgeMs(file) < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      current = parsePid(await fs.readFile(file, "utf8").catch(() => ""));
    }
    const held = !Number.isNaN(current)
      && current !== process.pid
      && processAlive(current)
      && await seatAgeMs(file) < SEAT_STALE_MS;
    if (held) return { claimed: false, owner: current };
    // A dead owner, a seat gone quiet, or a file naming no owner is taken
    // over. The takeover is the lock-breaker's shape, not a blind rename:
    // moving the seat aside is exclusive, so two processes that both judged
    // the seat stale cannot both walk away claiming it — the second rename
    // finds nothing to move and comes back around to re-read. The first
    // claimer after that wins the `wx` create above; the loser reads a live
    // pid and stands down.
    const aside = `${file}.${process.pid}.tmp`;
    const moved = await fs.rename(file, aside).then(() => true, () => false);
    if (moved) {
      // The content may have changed between the read above and this rename:
      // what got moved could be a claim a parallel starter created in that
      // gap. Rename preserves mtime, so the aside file answers the same
      // freshness question. A genuinely live seat goes back where it was —
      // costing this process a retry, not the other process its claim.
      const stolen = parsePid(await fs.readFile(aside, "utf8").catch(() => ""));
      const stolenHeld = !Number.isNaN(stolen)
        && stolen !== process.pid
        && processAlive(stolen)
        && await seatAgeMs(aside) < SEAT_STALE_MS;
      if (stolenHeld) {
        // The rename-back must not clobber a claim that landed in the gap
        // between moving the seat aside and putting it back: fs.rename
        // replaces silently, and a contender that wx-created the seat in that
        // window would keep serving under a file that no longer names it —
        // two processes both believing they own the journal. If the seat is
        // taken again, the newcomer won the create (the same rule the claim
        // itself uses); the next round re-judges the seat as it now stands.
        const taken = await fs.stat(file).then(() => true, () => false);
        if (!taken) {
          const back = await fs.rename(aside, file).then(() => true, () => false);
          if (!back) await fs.rm(aside, { force: true }).catch(() => {});
        } else {
          await fs.rm(aside, { force: true }).catch(() => {});
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      await fs.rm(aside, { force: true }).catch(() => {});
    }
  }
  // Four rounds without a stable answer: someone is actively contending for
  // the seat, and refusing to double-write is the whole point of the file.
  const current = parsePid(await fs.readFile(file, "utf8").catch(() => ""));
  return { claimed: false, owner: Number.isNaN(current) ? 0 : current };
}

/** Hands the seat back — only if it is still ours to give. */
export async function releaseOwnership(env = process.env) {
  const file = path.join(dataDir(env), "lane.pid");
  stopHeartbeat(file);
  try {
    const current = parsePid(await fs.readFile(file, "utf8"));
    if (current === process.pid) await fs.rm(file, { force: true });
  } catch {}
}
