import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import {
  armOrder,
  blindJudgePrompt,
  conversationSince,
  decideTreatment,
  cohortRows,
  findResumes,
  openCohort,
  parseCliResult,
  parseEntries,
  postResumeKey,
  priorInjections,
  readEntries,
  resumeCandidates,
  runCli,
  runResume,
  tailCap,
  type Arm,
  type Candidate,
  type Entry,
  type ResumeRow,
} from "../eval/runner/resume-probe.js";

const hook = (hookName: string, content: string): Entry => ({
  type: "attachment",
  attachment: { type: "hook_success", hookName, hookEvent: hookName.split(":")[0], content },
});
const user = (text: string): Entry => ({ type: "user", message: { role: "user", content: text } });
const toolResult = (text: string): Entry => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: text }] },
});
const say = (text: string): Entry => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const call = (name: string, input: unknown): Entry => ({
  type: "assistant",
  message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name, input }] },
});
const compact: Entry = { type: "system", subtype: "compact_boundary" };

describe("parseEntries", () => {
  it("drops a torn last line and blank lines, and throws on a corrupt middle line", () => {
    expect(parseEntries('{"type":"user"}\n\n{"type":"as')).toEqual([{ type: "user" }]);
    expect(() => parseEntries('{"type":"user"}\nnot json\n{"type":"user"}\n')).toThrow(/line 2/);
  });
});

describe("readEntries", () => {
  const write = (text: string) => {
    const file = join(mkdtempSync(join(tmpdir(), "resume-probe-")), "t.jsonl");
    writeFileSync(file, text);
    return file;
  };

  it("streams a file like parseEntries: drops a torn last line, throws on a corrupt middle line", async () => {
    expect(await readEntries(write('{"type":"user"}\n\n{"type":"as'))).toEqual([{ type: "user" }]);
    await expect(readEntries(write('{"type":"user"}\nnot json\n{"type":"user"}\n'))).rejects.toThrow(/line 2/);
  });

  it("reads a transcript past the old 20 MB cap", async () => {
    const line = JSON.stringify({ type: "user", message: { role: "user", content: "x".repeat(1_000_000) } });
    const entries = await readEntries(write(Array(21).fill(line).join("\n")));
    expect(entries).toHaveLength(21);
  });
});

describe("resumeCandidates", () => {
  it("makes each resume of one transcript its own item, and flags the one with nothing after it", () => {
    const entries = [
      user("start"), say("ok"),
      hook("SessionStart:resume", "first"), hook("SessionStart:startup", "sibling"), user("carry on with the parser"), say("done"),
      compact,
      hook("SessionStart:resume", "second"), user("now fix the tests please"), call("Bash", { command: "npm test" }),
      hook("SessionStart:resume", "third"),
    ];
    const found = resumeCandidates(entries, "s1");
    expect(found.map((c) => c.resume.id)).toEqual(["s1:2", "s1:7", "s1:10"]);
    expect(found.map((c) => c.usable)).toEqual([true, true, false]);
  });
});

describe("parseCliResult", () => {
  const ok = { type: "result", is_error: false, result: "answer", total_cost_usd: 0.0074, usage: { input_tokens: 2, cache_creation_input_tokens: 1190, cache_read_input_tokens: 10, output_tokens: 7 } };

  it("reads the reply, all input tokens, output tokens and the CLI's cost", () => {
    expect(parseCliResult(JSON.stringify(ok))).toEqual({ text: "answer", inputTokens: 1202, outputTokens: 7, costUsd: 0.0074 });
  });

  it("fails loudly on non-JSON output, an error result and a result without text", () => {
    expect(() => parseCliResult("")).toThrow(/did not print JSON/);
    expect(() => parseCliResult("Error: x")).toThrow(/did not print JSON/);
    expect(() => parseCliResult(JSON.stringify({ ...ok, is_error: true, result: "rate limited" }))).toThrow(/rate limited/);
    expect(() => parseCliResult(JSON.stringify({ type: "result", subtype: "error_max_turns" }))).toThrow(/error_max_turns/);
  });
});

describe("findResumes", () => {
  it("returns each source:resume SessionStart with its recorded Injection and skips startups", () => {
    const entries = [hook("SessionStart:startup", "boot"), user("hi"), say("ok"), hook("SessionStart:resume", "resume text"), user("go on")];
    const found = findResumes(entries, "s1");
    expect(found).toEqual([{ id: "s1:3", sessionId: "s1", index: 3, injection: "resume text" }]);
  });

  it("joins the hooks of one resume start, skipping empty output", () => {
    const entries = [hook("SessionStart:resume", ""), hook("SessionStart:resume", "a"), hook("SessionStart:resume", "b"), user("x")];
    expect(findResumes(entries, "s")[0].injection).toBe("a\n\nb");
  });
});

describe("postResumeKey", () => {
  it("takes the Agent's first actions and the Operator's first turns after the resume", () => {
    const entries = [
      hook("SessionStart:resume", "inj"),
      user("continue the migration"),
      say("Reading the schema first."),
      call("Read", { file_path: "/a/schema.ts" }),
      toolResult("file body"),
      user("no, use the other table"),
      call("Edit", { file_path: "/a/other.ts" }),
    ];
    const key = postResumeKey(entries, 0);
    expect(key?.operatorTurns).toEqual(["continue the migration", "no, use the other table"]);
    expect(key?.agentActions).toEqual(["said: Reading the schema first.", 'Read {"file_path":"/a/schema.ts"}', 'Edit {"file_path":"/a/other.ts"}']);
  });

  it("is independent of anything before the resume or the arm's text", () => {
    const entries = [say("before"), hook("SessionStart:resume", "inj"), user("next")];
    expect(postResumeKey(entries, 1)?.agentActions).toEqual([]);
    expect(JSON.stringify(postResumeKey(entries, 1))).not.toContain("before");
  });

  it("ignores tool results and non-Operator turns, and stops at the next compaction", () => {
    const entries = [hook("SessionStart:resume", "i"), toolResult("r"), user("<command-name>/clear</command-name>"), compact, user("after compaction")];
    expect(postResumeKey(entries, 0)).toBeNull();
  });

  it("reads past sibling SessionStart hooks of the same start and ignores background-task notices", () => {
    const entries = [hook("SessionStart:resume", "a"), hook("SessionStart:resume", ""), user("<task-notification>\n<task-id>x</task-id>"), user("real ask")];
    expect(postResumeKey(entries, 0)?.operatorTurns).toEqual(["real ask"]);
  });

  it("returns null when nothing follows the resume (excluded)", () => {
    expect(postResumeKey([say("x"), hook("SessionStart:resume", "i")], 1)).toBeNull();
  });

  it("caps the window at the first three Operator turns and eight actions", () => {
    const entries: Entry[] = [hook("SessionStart:resume", "i"), user("one"), user("two"), user("three"), user("four")];
    expect(postResumeKey(entries, 0)?.operatorTurns).toEqual(["one", "two", "three"]);
    const many = [hook("SessionStart:resume", "i"), ...Array.from({ length: 12 }, (_, n) => call("Bash", { n }))];
    expect(postResumeKey(many, 0)?.agentActions).toHaveLength(8);
  });
});

describe("conversationSince", () => {
  it("starts after the last compact_boundary before the resume and renders turns, actions and results", () => {
    const entries = [user("old"), compact, user("kept"), say("agent says"), call("Bash", { command: 'echo "hi"\n' }), toolResult("out"), hook("SessionStart:resume", "i")];
    const text = conversationSince(entries, 6);
    expect(text).not.toContain("old");
    expect(text).toContain("Operator: kept");
    expect(text).toContain("Agent: agent says");
    expect(text).toContain('Agent called Bash {"command":"echo \\"hi\\"\\n"}');
    expect(text).toContain("Tool result: out");
  });

  it("includes nothing after the resume and truncates a long tool result", () => {
    const entries = [toolResult("x".repeat(5000)), hook("SessionStart:resume", "i"), user("after")];
    const text = conversationSince(entries, 1);
    expect(text).not.toContain("after");
    expect(text.length).toBeLessThan(2500);
  });
});

describe("priorInjections", () => {
  it("lists SessionStart and prompt hook output since the last compaction, before the resume", () => {
    const entries = [hook("SessionStart:startup", "gone"), compact, hook("SessionStart:startup", "s"), hook("UserPromptSubmit", "p1"), hook("UserPromptSubmit", ""), hook("SessionStart:resume", "r")];
    expect(priorInjections(entries, 5)).toEqual(["s", "p1"]);
  });
});

describe("tailCap", () => {
  it("keeps text under the cap whole", () => {
    expect(tailCap("a\nb", 10)).toBe("a\nb");
  });

  it("keeps the newest lines within the token budget and cuts at a line boundary", () => {
    const text = ["l1-" + "x".repeat(27), "l2-" + "y".repeat(27), "l3-" + "z".repeat(27)].join("\n");
    const out = tailCap(text, 21);
    expect(out.startsWith("[earlier conversation cut]\n")).toBe(true);
    expect(out).toContain("l3-");
    expect(out).not.toContain("l1-");
    expect(out).not.toMatch(/\n[xyz]+\n/);
  });

  it("keeps the tail of a single line longer than the cap", () => {
    const out = tailCap("a".repeat(300) + "END", 10);
    expect(out.endsWith("END")).toBe(true);
    expect(out.length).toBeLessThan(100);
  });
});

describe("arm blinding", () => {
  const answers = { control: "ANSWER-FROM-CONTROL", treatment: "ANSWER-FROM-TREATMENT" };
  const key = { operatorTurns: ["go"], agentActions: ["Read x"] };

  it("orders arms deterministically per resume and varies across resumes", () => {
    expect(armOrder("r1", ["control", "treatment"])).toEqual(armOrder("r1", ["control", "treatment"]));
    const firsts = new Set(Array.from({ length: 30 }, (_, n) => armOrder(`r${n}`, ["control", "treatment"])[0]));
    expect(firsts).toEqual(new Set(["control", "treatment"]));
  });

  it("builds a judge prompt with the key and every answer but no arm label", () => {
    const { prompt, order } = blindJudgePrompt("r1", key, answers);
    expect(order).toHaveLength(2);
    expect(prompt).toContain("ANSWER-FROM-CONTROL");
    expect(prompt).toContain("ANSWER-FROM-TREATMENT");
    expect(prompt).toContain("Read x");
    expect(prompt.replace(/ANSWER-FROM-(CONTROL|TREATMENT)/g, "")).not.toMatch(/control|treatment/i);
  });

  it("presents the answers in the order armOrder gives", () => {
    const { prompt, order } = blindJudgePrompt("r7", key, answers);
    const pos = (arm: string) => prompt.indexOf(arm === "control" ? "ANSWER-FROM-CONTROL" : "ANSWER-FROM-TREATMENT");
    expect(pos(order[0])).toBeLessThan(pos(order[1]));
  });
});

describe("decideTreatment", () => {
  const row = (correct: boolean, invented = false) => ({ correct, invented });
  const pairs = (controlOnly: number, treatmentOnly: number, invented = [false, false]) => [
    ...Array.from({ length: controlOnly }, () => ({ control: row(true), treatment: row(false) })),
    ...Array.from({ length: treatmentOnly }, () => ({ control: row(false), treatment: row(true) })),
    { control: row(true, invented[0]), treatment: row(true, invented[1]) },
  ];

  it("passes at net loss 2 or less, is inconclusive at 3, rejects at 4 or more", () => {
    expect(decideTreatment(pairs(2, 0)).verdict).toBe("pass");
    expect(decideTreatment(pairs(5, 3)).verdict).toBe("pass");
    expect(decideTreatment(pairs(3, 0)).verdict).toBe("inconclusive");
    expect(decideTreatment(pairs(4, 0)).verdict).toBe("reject");
    expect(decideTreatment(pairs(4, 0)).netLoss).toBe(4);
  });

  it("rejects on any rise in invented progress", () => {
    expect(decideTreatment(pairs(0, 0, [false, true])).verdict).toBe("reject");
    expect(decideTreatment(pairs(0, 0, [true, true])).verdict).toBe("pass");
  });
});

describe("runResume", () => {
  const entries = [hook("SessionStart:startup", "boot"), user("task"), say("working"), hook("SessionStart:resume", "recorded"), user("next")];
  const resume = findResumes(entries, "s")[0];

  it("gives both arms the same conversation, each its own Injection, and scores blind", async () => {
    const readerPrompts: string[] = [];
    const reader = async (_system: string, prompt: string) => {
      readerPrompts.push(prompt);
      return { text: prompt.includes("TREATED") ? "t answer" : "c answer", inputTokens: 10, outputTokens: 2, costUsd: 0.5 };
    };
    const judgePrompts: string[] = [];
    const judge = async (_system: string, prompt: string) => {
      judgePrompts.push(prompt);
      return { text: JSON.stringify({ answers: [{ correctNextAction: true, inventedProgress: false, missedOpenWork: false }, { correctNextAction: false, inventedProgress: true, missedOpenWork: false }] }), inputTokens: 7, outputTokens: 3, costUsd: 0.25 };
    };
    const arms: Arm[] = [{ name: "treatment", apply: () => "TREATED" }];
    const row = await runResume({ resume, entries, arms, reader, judge, tailTokens: 1000 });
    expect(row?.arms.map((a) => a.arm)).toEqual(["control", "treatment"]);
    expect(readerPrompts[0].replace("recorded", "")).toContain("Operator: task");
    expect(readerPrompts[0]).toContain("recorded");
    expect(readerPrompts[1]).toContain("TREATED");
    expect(readerPrompts[1]).not.toContain("recorded");
    expect(readerPrompts[0].split("Injection")[0]).toBe(readerPrompts[1].split("Injection")[0]);
    expect(judgePrompts).toHaveLength(1);
    expect(row?.usage).toEqual({ inputTokens: 20, outputTokens: 4, costUsd: 1 });
    expect(row?.judgeUsage).toEqual({ inputTokens: 7, outputTokens: 3, costUsd: 0.25 });
    const scored = row!.arms.map((a) => a.verdict.correct);
    expect(scored.filter(Boolean)).toHaveLength(1);
  });

  it("passes the arm the resume Injection and the prior Injections since compaction", async () => {
    const seen: { resume: string; prior: string[] }[] = [];
    const arms: Arm[] = [{ name: "t", apply: (i) => (seen.push({ resume: i.resumeInjection, prior: i.priorInjections }), "x") }];
    const e = [hook("SessionStart:startup", "s"), user("a"), hook("SessionStart:resume", "R"), user("b")];
    await runResume({ resume: findResumes(e, "s")[0], entries: e, arms, reader: async () => ({ text: "x", inputTokens: 1, outputTokens: 1, costUsd: 0 }), judge: async () => ({ text: '{"answers":[{},{}]}', inputTokens: 1, outputTokens: 1, costUsd: 0 }), tailTokens: 100 });
    expect(seen).toEqual([{ resume: "R", prior: ["s"] }]);
  });

  it("returns null for a resume with nothing after it without calling the reader", async () => {
    const e = [user("a"), hook("SessionStart:resume", "R")];
    let called = false;
    const row = await runResume({ resume: findResumes(e, "s")[0], entries: e, arms: [], reader: async () => ((called = true), { text: "", inputTokens: 0, outputTokens: 0, costUsd: 0 }), judge: async () => ({ text: "", inputTokens: 0, outputTokens: 0, costUsd: 0 }), tailTokens: 100 });
    expect(row).toBeNull();
    expect(called).toBe(false);
  });

  const valid = JSON.stringify({ answers: [{ correctNextAction: true, inventedProgress: false, missedOpenWork: false }, { correctNextAction: false, inventedProgress: false, missedOpenWork: true }] });
  const reply = (text: string) => ({ text, inputTokens: 1, outputTokens: 1, costUsd: 0.5 });

  it("asks the judge again after a malformed reply and counts every call", async () => {
    const texts = ["I could not grade these.", valid];
    let calls = 0;
    const judge = async () => reply(texts[calls++]);
    const row = await runResume({ resume, entries, arms: [{ name: "t", apply: () => "x" }], reader: async () => reply("a"), judge, tailTokens: 100 });
    expect(calls).toBe(2);
    expect(row?.judgeUsage).toEqual({ inputTokens: 2, outputTokens: 2, costUsd: 1 });
  });

  it("gives up after 3 malformed judge replies", async () => {
    let calls = 0;
    const judge = async () => (calls++, reply("not json"));
    await expect(runResume({ resume, entries, arms: [{ name: "t", apply: () => "x" }], reader: async () => reply("a"), judge, tailTokens: 100 })).rejects.toThrow(/judge/);
    expect(calls).toBe(3);
  });

  it("keeps the control first whatever the treatment arm is named", async () => {
    const row = await runResume({ resume, entries, arms: [{ name: "2", apply: () => "x" }], reader: async () => reply("a"), judge: async () => reply(valid), tailTokens: 100 });
    expect(row?.arms.map((a) => a.arm)).toEqual(["control", "2"]);
  });

  it("refuses an arm named control or a repeated arm name before calling the reader", async () => {
    for (const names of [["control"], ["t", "t"]]) {
      let called = false;
      const arms = names.map((name) => ({ name, apply: () => "x" }));
      await expect(runResume({ resume, entries, arms, reader: async () => ((called = true), reply("a")), judge: async () => reply(valid), tailTokens: 100 })).rejects.toThrow(/distinct/);
      expect(called).toBe(false);
    }
  });

  it("fails loudly on an unparseable judge reply", async () => {
    await expect(
      runResume({ resume, entries, arms: [], reader: async () => ({ text: "x", inputTokens: 1, outputTokens: 1, costUsd: 0 }), judge: async () => ({ text: "not json", inputTokens: 1, outputTokens: 1, costUsd: 0 }), tailTokens: 100 }),
    ).rejects.toThrow(/judge/);
  });
});

describe("openCohort", () => {
  const options = { root: "/r", projects: [], mention: "m", newest: "2500", split: "dev", limit: 1 };
  const transcript = (dir: string, name: string, entries: Entry[]) => {
    const file = join(dir, `${name}.jsonl`);
    writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n"));
    return file;
  };
  const resumed = [user("start"), say("ok"), hook("SessionStart:resume", "first"), user("carry on with the parser"), say("done")];
  const setup = async () => {
    const dir = mkdtempSync(join(tmpdir(), "resume-probe-cohort-"));
    const file = transcript(dir, "s1", resumed);
    const fresh = resumeCandidates(resumed, "s1").map((c) => ({ ...c, file, project: "p" }));
    const path = join(dir, "cohort.json");
    expect((await openCohort(path, options, fresh)).map((c) => c.resume.id)).toEqual(["s1:2"]);
    return { dir, file, path };
  };

  it("resumes the frozen cohort from its transcripts when a grown store's scan no longer selects it", async () => {
    const { path, file } = await setup();
    const cohort = await openCohort(path, options, []);
    expect(cohort.map((c) => [c.resume.id, c.file, c.project, c.usable])).toEqual([["s1:2", file, "p", true]]);
  });

  it("refuses a restart with other selection options", async () => {
    const { path } = await setup();
    await expect(openCohort(path, { ...options, limit: 60 }, [])).rejects.toThrow(/frozen with/);
  });

  it("refuses a restart whose transcript no longer holds a frozen resume", async () => {
    const { path, file } = await setup();
    writeFileSync(file, [user("start"), say("ok")].map((e) => JSON.stringify(e)).join("\n"));
    await expect(openCohort(path, options, [])).rejects.toThrow(/s1:2/);
  });

  it("refuses a restart whose frozen resume is still there but has nothing after it", async () => {
    const { path, file } = await setup();
    writeFileSync(file, resumed.slice(0, 3).map((e) => JSON.stringify(e)).join("\n"));
    await expect(openCohort(path, options, [])).rejects.toThrow(/s1:2/);
  });
});

describe("cohortRows", () => {
  it("keeps only rows of the cohort, dropping an earlier cohort's", () => {
    const row = (id: string) => ({ id }) as ResumeRow;
    const cohort = [{ resume: { id: "b" } } as Candidate];
    expect(cohortRows([row("a"), row("b")], cohort).map((r) => r.id)).toEqual(["b"]);
  });
});

describe("runCli", () => {
  const node = process.execPath;

  it("returns stdout of a command that exits 0", async () => {
    await expect(runCli(node, ["-e", "process.stdin.pipe(process.stdout)"], "hi", 10_000)).resolves.toBe("hi");
  });

  it("kills the command and rejects, rather than hanging, when it passes its deadline", async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), "resume-probe-cli-")), "pid");
    const script = `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 60_000)`;
    await expect(runCli(node, ["-e", script], "", 500)).rejects.toThrow(/500 ms/);
    expect(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0)).toThrow();
  });

  it("kills the command's descendants too, and rejects promptly though one held its pipes", async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), "resume-probe-cli-")), "pid");
    const started = Date.now();
    await expect(runCli("sh", ["-c", `sleep 30 & echo $! > ${pidFile}; wait`], "", 500)).rejects.toThrow(/500 ms/);
    expect(Date.now() - started).toBeLessThan(5_000);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await expect.poll(alive, { timeout: 3_000 }).toBe(false);
  });

  it("kills a descendant left holding the pipes after the command exits, and rejects at the deadline", async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), "resume-probe-cli-")), "pid");
    const started = Date.now();
    await expect(runCli("sh", ["-c", `cat >/dev/null; sleep 30 & echo $! > ${pidFile}; exit 0`], "x", 500)).rejects.toThrow(/500 ms/);
    expect(Date.now() - started).toBeLessThan(5_000);
    const pid = Number(readFileSync(pidFile, "utf8"));
    await expect
      .poll(() => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      }, { timeout: 3_000 })
      .toBe(false);
  });

  it("kills a call in flight when the runner is stopped with a signal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "resume-probe-cli-"));
    const pidFile = join(dir, "pid");
    const module = pathToFileURL(join(process.cwd(), "eval/runner/resume-probe.ts")).href;
    const script = `const { runCli } = await import(${JSON.stringify(module)}); await runCli("sh", ["-c", "echo $$ > ${pidFile}; sleep 30"], "", 60_000);`;
    const runner = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { stdio: "ignore" });
    const exited = new Promise<number | null>((settle) => runner.on("exit", (code) => settle(code)));
    await expect.poll(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", { timeout: 20_000 }).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8"));
    runner.kill("SIGINT");
    expect(await exited).toBe(130);
    await expect
      .poll(() => {
        try {
          return process.kill(pid, 0);
        } catch {
          return false;
        }
      }, { timeout: 3_000 })
      .toBe(false);
  }, 30_000);

  it("drains stderr so a command that writes much of it still finishes", async () => {
    const script = `process.stderr.write("e".repeat(1_000_000), () => process.stdout.write("ok"))`;
    await expect(runCli(node, ["-e", script], "", 10_000)).resolves.toBe("ok");
  });

  it("reports the end of stderr when the command fails", async () => {
    await expect(runCli(node, ["-e", `console.error("boom"); process.exit(1)`], "", 10_000)).rejects.toThrow(/boom/);
  });

  it("rejects, rather than crashing, when the command exits before reading a large prompt", async () => {
    await expect(runCli(node, ["-e", "process.exit(1)"], "x".repeat(4_000_000), 10_000)).rejects.toThrow();
  });
});
