import { describe, expect, it } from "vitest";
import { csvCell, exportFilename, LOG_CSV_HEADER, logCsv } from "./export.js";

describe("csv export", () => {
  it("quotes per RFC 4180", () => {
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("line\nbreak")).toBe('"line\nbreak"');
    expect(csvCell(undefined)).toBe("");
    expect(csvCell("12.5")).toBe("12.5");
  });

  it("neutralises formulas in free text only", () => {
    expect(csvCell("=HYPERLINK(1)", true)).toBe("'=HYPERLINK(1)");
    expect(csvCell("+1", true)).toBe("'+1");
    expect(csvCell("@x", true)).toBe("'@x");
    expect(csvCell("-12.5")).toBe("-12.5");
  });

  it("renders a log row", () => {
    expect(LOG_CSV_HEADER).toBe("ts,id,level,category,event,message,context,mode\r\n");
    const line = logCsv(
      {
        id: "l1",
        botId: "b1",
        ts: "2026-09-25T12:00:00.000Z",
        level: "INFO",
        category: "ORDER",
        message: "=cmd",
        context: { a: 1 },
      } as never,
      "paper",
    );
    expect(line).toBe(`2026-09-25T12:00:00.000Z,l1,INFO,ORDER,,'=cmd,"{""a"":1}",paper\r\n`);
  });

  it("builds a safe filename", () => {
    const now = new Date("2026-09-25T12:00:00Z");
    expect(exportFilename("My Bot/../x", "trades.csv", now)).toBe("My_Bot_.._x-trades-2026-09-25.csv");
    expect(exportFilename("日本", "logs.json", now)).toBe("bot-logs-2026-09-25.json");
  });
});
