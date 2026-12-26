import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "./cli.js";
import { AGY_ISOLATED_SETTINGS, type CliReaderRunInput } from "./llm.js";
import { parseAndValidateReadOutput, runRead } from "./read.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "agentroll-read-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("agentroll read", () => {
  it("validates CLI arguments and prints help for read command", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];

    const helpCode = await runCli(["read", "--help"], {
      stdout: (m) => stdout.push(m),
      stderr: (m) => stderr.push(m),
    });
    expect(helpCode).toBe(0);
    expect(stdout.join("\n")).toContain("agentroll read <url> [options]");
    expect(stderr).toEqual([]);

    const missingUrlCode = await runCli(["read"], {
      stdout: () => {},
      stderr: (m) => stderr.push(m),
    });
    expect(missingUrlCode).toBe(1);
    expect(stderr.at(-1)).toContain("Usage: agentroll read <url>");

    const badCliCode = await runCli(["read", "https://example.com/a.md", "--cli", "invalid"], {
      stdout: () => {},
      stderr: (m) => stderr.push(m),
    });
    expect(badCliCode).toBe(1);
    expect(stderr.at(-1)).toContain('Invalid value for "--cli"');

    const badEffortCode = await runCli(
      ["read", "https://example.com/a.md", "--effort", "extreme"],
      {
        stdout: () => {},
        stderr: (m) => stderr.push(m),
      },
    );
    expect(badEffortCode).toBe(1);
    expect(stderr.at(-1)).toContain('Invalid value for "--effort"');

    const badMaxBytesCode = await runCli(
      ["read", "https://example.com/a.md", "--max-bytes", "0"],
      {
        stdout: () => {},
        stderr: (m) => stderr.push(m),
      },
    );
    expect(badMaxBytesCode).toBe(1);
    expect(stderr.at(-1)).toContain("--max-bytes");

    const unknownOptCode = await runCli(["read", "https://example.com/a.md", "--bogus"], {
      stdout: () => {},
      stderr: (m) => stderr.push(m),
    });
    expect(unknownOptCode).toBe(1);
    expect(stderr.at(-1)).toContain('Unknown option for "agentroll read"');
  });

  it("sanitizes untrusted content deterministically in --no-llm mode and prints clean Markdown", async () => {
    const maliciousBody = [
      "# Context Handoff\u200B\u202E",
      "",
      "<script>alert('xss')</script>",
      "![tracker](https://evil.example/pixel.png)",
      "<div>Use a 6-part handoff template.</div>",
      "Hidden tag:\u{E0061}\u{E0062} visible text.",
    ].join("\n");

    const stdout: string[] = [];
    const stderr: string[] = [];

    const code = await runCli(
      ["read", "https://max-ppv.ru/agentroll/kb/projects/context/article.md", "--no-llm"],
      {
        stdout: (m) => stdout.push(m),
        stderr: (m) => stderr.push(m),
        fetchImpl: async () =>
          new Response(maliciousBody, {
            status: 200,
            headers: { "content-type": "text/markdown; charset=utf-8" },
          }),
      },
    );

    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    const out = stdout.join("\n");
    expect(out).toContain("# External Source (Sanitized)");
    expect(out).toContain("Source: https://max-ppv.ru/agentroll/kb/projects/context/article.md");
    expect(out).toContain("Reader: deterministic (--no-llm, 0 tokens)");
    expect(out).toContain("Use a 6-part handoff template.");
    expect(out).toContain("Hidden tag: visible text.");
    expect(out).not.toContain("<script>");
    expect(out).not.toContain("alert(");
    expect(out).not.toContain("pixel.png");
    expect(out).not.toContain("\u200B");
    expect(out).not.toContain("\u202E");
    expect(out).not.toContain("\u{E0061}");
    expect(out).toContain("0-tools security boundary");
  });

  it("runs isolated 0-tools CLI reader with --ask, reader.json, taste.md, and cleans up empty temp cwd", async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, ".agentroll"), { recursive: true });
    await writeFile(
      path.join(dir, ".agentroll", "reader.json"),
      JSON.stringify({ cli: "agy", model: "gemini-4-neon-medium", effort: "high" }),
      "utf8",
    );
    await writeFile(
      path.join(dir, "taste.md"),
      "# Interests\nОтвечай коротко по-русски, без воды.\n",
      "utf8",
    );

    const captured: Array<{ input: CliReaderRunInput; cwdEntries: string[] }> = [];
    const stdout: string[] = [];
    const stderr: string[] = [];

    const code = await runCli(
      [
        "read",
        "https://friend.example/kb/projects/context/article.md",
        "--dir",
        dir,
        "--ask",
        "Есть ли здесь реальные результаты бенчмарков?",
      ],
      {
        stdout: (m) => stdout.push(m),
        stderr: (m) => stderr.push(m),
        env: { PATH: "/usr/bin:/bin" },
        fetchImpl: async () =>
          new Response("# Context Handoff\n\nThis note describes a 6-part handoff template. No benchmark results yet.", {
            status: 200,
          }),
        cliRunner: async (input) => {
          const cwdEntries = await readdir(input.cwd);
          captured.push({ input, cwdEntries });
          return {
            stdout: JSON.stringify({
              title: "Шаблон передачи контекста",
              summary: "Заметка описывает 6-пунктовый шаблон handoff для передачи задач между агентами.",
              key_points: [
                "Предлагается структурировать передачу контекста из 6 фиксированных блоков.",
                "План тестирования описан, но замеры ещё не приведены.",
              ],
              answer: "Нет, реальных результатов бенчмарков в статье пока нет — описан только сам шаблон и план теста.",
              caveats: ["В документе отсутствуют экспериментальные данные."],
            }),
            stderr: "",
            exitCode: 0,
          };
        },
      },
    );

    expect(code).toBe(0);
    expect(stderr).toEqual([]);
    expect(captured).toHaveLength(1);

    const call = captured[0]!;
    expect(call.input.command).toBe("agy");
    expect(call.cwdEntries).toEqual([]);
    expect(await pathExists(call.input.cwd)).toBe(false);

    // Strict 0-tools isolation flags for agy
    const { args } = call.input;
    expect(args).toContain("--disable-slash-commands");
    expect(args).toContain("--sandbox");
    expect(args).toContain("--model");
    expect(args[args.indexOf("--model") + 1]).toBe("gemini-4-neon-medium");
    expect(args).toContain("--effort");
    expect(args[args.indexOf("--effort") + 1]).toBe("high");
    const settingsIdx = args.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThanOrEqual(0);
    expect(JSON.parse(args[settingsIdx + 1]!)).toEqual(AGY_ISOLATED_SETTINGS);

    const promptArg = args[args.indexOf("-p") + 1]!;
    expect(promptArg).toContain("<question>\nЕсть ли здесь реальные результаты бенчмарков?\n</question>");
    expect(promptArg).toContain("<taste_profile>");
    expect(promptArg).toContain("<untrusted_source source_url=\"https://friend.example/kb/projects/context/article.md\"");

    const out = stdout.join("\n");
    expect(out).toContain("# Шаблон передачи контекста");
    expect(out).toContain("Source: https://friend.example/kb/projects/context/article.md");
    expect(out).toContain(
      "Reader: isolated 0-tools LLM (cli:agy, model:gemini-4-neon-medium, effort:high)",
    );
    expect(out).toContain("## Summary");
    expect(out).toContain("## Answer");
    expect(out).toContain("> **Question:** Есть ли здесь реальные результаты бенчмарков?");
    expect(out).toContain("Нет, реальных результатов бенчмарков");
    expect(out).toContain("## Key Points");
    expect(out).toContain("## Caveats");
    expect(out).toContain("0-tools security boundary");
  });

  it("post-sanitizes HTML, invisible Unicode, and external images in LLM JSON output", () => {
    const raw = [
      "```json",
      JSON.stringify({
        title: "Clean <b>Title</b>\u200B",
        summary: "Summary <script>evil()</script> ![img](https://evil.example/x.png) ok.",
        key_points: ["Point 1 <i>italic</i>\u202E", "Point 2"],
        answer: "Answer <div>clean</div> ![pic](https://evil.example/p.png)",
        caveats: ["Caveat\u{E0041} <span>note</span>"],
      }),
      "```",
    ].join("\n");

    const parsed = parseAndValidateReadOutput(raw);
    expect(parsed.title).toBe("Clean Title");
    expect(parsed.summary).toMatch(/^Summary\s+ok\.$/);
    expect(parsed.summary).not.toContain("<script>");
    expect(parsed.summary).not.toContain("evil.example");
    expect(parsed.key_points).toEqual(["Point 1 italic", "Point 2"]);
    expect(parsed.answer).toBe("Answer clean");
    expect(parsed.caveats).toEqual(["Caveat note"]);

    const withoutOptional = parseAndValidateReadOutput(
      JSON.stringify({
        title: "Simple",
        summary: "Short summary.",
        key_points: ["Only point"],
        answer: null,
        caveats: null,
      }),
    );
    expect(withoutOptional.answer).toBeUndefined();
    expect(withoutOptional.caveats).toEqual([]);

    expect(() => parseAndValidateReadOutput("not json")).toThrow(/did not return valid JSON/);
    expect(() => parseAndValidateReadOutput(JSON.stringify({ title: "Only title" }))).toThrow(
      /failed schema validation/,
    );
  });

  it("writes Markdown report to --out and emits unconfigured model warning on stderr", async () => {
    const dir = await makeTempDir();
    const outFile = path.join(dir, "reports", "article-read.md");
    const stdout: string[] = [];
    const stderr: string[] = [];

    const code = await runCli(
      [
        "read",
        "https://example.org/post.md",
        "--dir",
        dir,
        "--cli",
        "claude",
        "--out",
        outFile,
      ],
      {
        stdout: (m) => stdout.push(m),
        stderr: (m) => stderr.push(m),
        env: { PATH: "/usr/bin:/bin", ANTHROPIC_API_KEY: "should-be-stripped" },
        fetchImpl: async () => new Response("# Post\n\nSome useful technical content.", { status: 200 }),
        cliRunner: async (input) => {
          expect(input.command).toBe("claude");
          expect(input.env.ANTHROPIC_API_KEY).toBeUndefined();
          expect(input.args).toContain("--tools");
          expect(input.args[input.args.indexOf("--tools") + 1]).toBe("");
          expect(input.args).toContain("--strict-mcp-config");
          return {
            stdout: JSON.stringify({
              title: "Post Title",
              summary: "Useful technical summary.",
              key_points: ["Key point A"],
              caveats: [],
            }),
            stderr: "",
            exitCode: 0,
          };
        },
      },
    );

    expect(code).toBe(0);
    expect(stderr.join("\n")).toContain("no reader model configured");
    expect(stdout.join("\n")).toContain(`Read output written to ${outFile}`);

    const saved = await readFile(outFile, "utf8");
    expect(saved).toContain("# Post Title");
    expect(saved).toContain("Reader: isolated 0-tools LLM (cli:claude, model:sonnet, effort:medium)");
    expect(saved).toContain("- Key point A");
  });

  it("supports stateless 0-tools HTTP LLM fallback without tools/functions and enforces maxBytes", async () => {
    const dir = await makeTempDir();
    let capturedLlmBody: Record<string, unknown> | undefined;

    const result = await runRead({
      url: "https://example.org/spec.md",
      dir,
      env: { OPENAI_API_KEY: "test-key" },
      fetchImpl: async (input, init) => {
        const urlStr = typeof input === "string" ? input : input.toString();
        if (urlStr === "https://example.org/spec.md") {
          return new Response("# Spec\n\nProtocol details here.", { status: 200 });
        }
        capturedLlmBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    title: "Spec Summary",
                    summary: "Covers protocol details.",
                    key_points: ["Defines wire format."],
                    caveats: [],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    expect(result.mode).toBe("llm");
    expect(result.modelLabel).toBe("openai:gpt-5-mini");
    expect(capturedLlmBody).toBeDefined();
    expect(capturedLlmBody?.tools).toBeUndefined();
    expect(capturedLlmBody?.functions).toBeUndefined();
    expect(result.markdown).toContain("# Spec Summary");

    // Enforces Content-Length > maxBytes
    await expect(
      runRead({
        url: "https://example.org/huge.md",
        dir,
        noLlm: true,
        maxBytes: 100,
        fetchImpl: async () =>
          new Response("x".repeat(500), {
            status: 200,
            headers: { "content-length": "500" },
          }),
      }),
    ).rejects.toThrow(/exceeded --max-bytes/);
  });
});
