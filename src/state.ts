// What every part of the viewer shares: the environment, the transcript types, the agent pane it
// shows, and the few bits of view state that several modules change.
import { existsSync } from "fs";
import { homedir } from "os";

export const HOME = homedir();
export const REX = process.env.REX_BIN || "rex";

export type Role = "user" | "agent" | "event"; // event: a line across the thread, like "Conversation compacted"
// What the agent did in a turn, in order: what it said between steps, the steps, and its thinking.
export type Trail = { k: "note" | "step" | "think"; s: string }[];
// A message the sheet or a reply points at.
export type MsgRef = { key: string; role: Role; text: string; at?: number };
// One end of a tap-to-select selection: the message, the line within it, the column, and that
// row's text when it was tapped (so the copy still finds it after scrolling).
export type PickEnd = { key: string; dl: number; x: number; cells: string[] };
// A helper the agent started (a subagent): what it was asked to do, how it is doing, what it found.
export type Helper = { desc: string; bg: boolean; status: "working" | "done" | "failed" | "stopped"; result: string };
export type Msg = { role: Role; text: string; parts?: string[]; at?: number; steps?: string[]; trail?: Trail; helper?: Helper };
// Claude's task list (TodoWrite, or TaskCreate/TaskUpdate in newer versions).
export type Todo = { id: string; text: string; active?: string; status: string };
export type State = { agent: string; msgs: Msg[]; working: boolean; since: number | null; steps: number; note: string; trail?: Trail; todos?: Todo[]; model?: string; effort?: string };

// REXCHAT_TEST=1: a look-only view for testing. It never types into the agent pane or toggles chat mode.
export const TEST = !!process.env.REXCHAT_TEST;

// The Rex block of the agent pane this view shows, from --target.
export let target = "";
export function setTarget(t: string) { target = t; }
// Rex takes a pane id wherever a session goes, so every rex call is aimed at the agent pane's own
// session ("-s", before the subcommand), even when this view runs somewhere else.
export const rs = (): string[] => (target.startsWith("block:") ? ["-s", target] : []);
// rex open sends a file or link to the device showing this pane. It takes no session flag: it
// finds the device from the pane the view runs in. When that device is this computer, Rex declines
// a file (there's nothing to send), so the file opens here in its default app instead.
export async function rexOpen(args: string[]): Promise<number> {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  const here = async () => { try { return await Bun.spawn([opener, ...args], { stdout: "ignore", stderr: "ignore" }).exited; } catch { return 1; } };
  // Asking Rex first when the pane is only shown on this computer makes the app show an "Action
  // failed" notice before the file opens here, so a file goes straight to the local app then.
  if (args.every((a) => existsSync(a)) && (await shownOnlyHere())) return here();
  const pr = Bun.spawn([REX, "open", ...args], { stdout: "ignore", stderr: "pipe" });
  const [code, err] = await Promise.all([pr.exited, new Response(pr.stderr).text()]);
  if (!code || !/another computer/i.test(err)) return code;
  return here();
}
// Whether every Rex app showing this view's session runs on this computer: an app on the local
// socket is here; one on a phone or another computer connects over the network.
async function shownOnlyHere(): Promise<boolean> {
  try {
    const out = async (a: string[]) => { const p = Bun.spawn([REX, ...a], { stdout: "pipe", stderr: "ignore" }); return (await p.exited) ? "" : await new Response(p.stdout).text(); };
    const [me, cl] = await Promise.all([out(["whoami", "--json"]), out(["client", "ls", "--json"])]);
    const session = JSON.parse(me).session_id;
    const apps = (JSON.parse(cl).clients || []).filter((c: any) => c.info?.kind === "app" && (c.session_ids || []).includes(session));
    return !!session && apps.length > 0 && apps.every((c: any) => c.principal?.transport === "unix");
  } catch { return false; }
}

// View state that more than one module changes.
export const S = {
  input: "", // the message field
  flash: "", // a short notice in the status line, shown until flashUntil
  flashUntil: 0,
  scroll: 0, // lines scrolled up from the newest
  lastFrame: "", // "" repaints everything on the next frame
  menuSel: 0, // highlighted row of the slash-command menu
  tasksOpen: null as boolean | null, // the task list unfolded (null: the default for the screen)
  sheetFor: null as MsgRef | null, // the message whose sheet (reactions, Reply, Copy) is open
  replyTo: null as MsgRef | null, // the message your next one replies to
  strip: false, // this process is a media strip (rexchat strip), not a chat view
  suspended: false, // your editor has the terminal (Ctrl+G): nothing is drawn
  pick: null as { ref: MsgRef; a?: PickEnd; b?: PickEnd; done?: boolean } | null, // tap-to-select in one message
};
