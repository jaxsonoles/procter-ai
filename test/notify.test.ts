import { afterEach, expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { notify } from "../src/notify.ts";

const realPlatform = process.platform;
afterEach(() => {
  Object.defineProperty(process, "platform", { value: realPlatform });
});

/** Read a single-quoted PowerShell string the way PowerShell does: any of these five characters quotes. */
function readPsString(script: string, start: number) {
  const isQuote = (c: string | undefined) => !!c && "'\u2018\u2019\u201a\u201b".includes(c);
  let value = "";
  let i = start + 1;
  for (; i < script.length; i++) {
    if (isQuote(script[i])) {
      if (!isQuote(script[i + 1])) break;
      i++;
    }
    value += script[i];
  }
  return { value, rest: script.slice(i + 1) };
}

test("an assignment title can't end the PowerShell string and run a command", () => {
  Object.defineProperty(process, "platform", { value: "win32" });
  const spawn = spyOn(childProcess, "spawnSync").mockReturnValue({ status: 0 } as ReturnType<typeof childProcess.spawnSync>);
  try {
    for (const quote of ["'", "\u2018", "\u2019", "\u201a", "\u201b"]) {
      const title = `Due soon: Essay 1${quote}); calc.exe; (${quote}`;
      expect(notify(title, "BIO 101")).toBe(true);
      const script = (spawn.mock.lastCall![1] as string[]).at(-1)!;
      const xml = readPsString(script, script.indexOf("LoadXml(") + "LoadXml(".length);
      expect(xml.value).toContain(`<text>${title}</text>`);
      expect(xml.rest).toStartWith("); $t = ");
    }
  } finally {
    spawn.mockRestore();
  }
});
