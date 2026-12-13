import { describe, expect, test } from "bun:test";
import { mdToHtml, previewPage } from "../src/preview.ts";

describe("Select Text page", () => {
  test("headings, bold, lists and named links", () => {
    const h = mdToHtml("## Plan\n\n**Step one** then [the docs](https://example.com/d).\n\n- a\n- b\n\n1. first\n2. second");
    expect(h).toContain("<h3>Plan</h3>");
    expect(h).toContain("<strong>Step one</strong>");
    expect(h).toContain('<a href="https://example.com/d">the docs</a>');
    expect(h).toContain('<ul><li><span class="mk">• </span>a</li><li><span class="mk">• </span>b</li></ul>');
    expect(h).toContain('<ol><li><span class="mk">1. </span>first</li><li><span class="mk">2. </span>second</li></ol>');
  });
  test("a table becomes a real table with a header", () => {
    const h = mdToHtml("| A | B |\n|---|---|\n| 1 | 2 |");
    expect(h).toBe('<table data-copy="table"><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>');
  });
  test("code keeps its spacing and is escaped", () => {
    const h = mdToHtml("```ts\nif (a < b) {\n  go();\n}\n```");
    expect(h).toBe('<pre data-copy="code"><code>if (a &lt; b) {\n  go();\n}</code></pre>');
  });
  test("a quote is offered as a draft", () => {
    expect(mdToHtml("> Hi Kai,\n> see you then.")).toContain('<blockquote data-copy="draft"><p>Hi Kai,<br>see you then.</p></blockquote>');
  });
  test("markup in the text is escaped, never run", () => {
    const page = previewPage("t", "You", mdToHtml("<script>alert(1)</script>"));
    expect(page).not.toContain("<script>alert");
    expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
});
