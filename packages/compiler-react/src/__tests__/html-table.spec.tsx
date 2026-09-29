import { describe, expect, it } from "vitest";
import { markdownFormatter, textFormatter, xmlFormatter } from "@agentick/formatters";

import { System } from "../react/components/index.js";
import { renderTemplate } from "../template.js";

const Inventory = () => (
  <System>
    <table>
      <thead>
        <tr>
          <th>Item</th>
          <th>Qty</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>Bolts</td>
          <td>
            <strong>40</strong>
          </td>
        </tr>
        <tr>
          <td>Nuts</td>
          <td>12</td>
        </tr>
      </tbody>
    </table>
  </System>
);

describe("plain-HTML tables", () => {
  it("lower to a GFM table under markdown", async () => {
    const { output } = await renderTemplate(<Inventory />, { formatter: markdownFormatter });
    expect(output).toBe(
      "**system:** | Item  | Qty    |\n| ----- | ------ |\n| Bolts | **40** |\n| Nuts  | 12     |",
    );
  });

  it("lower to table/tr/th/td under xml", async () => {
    const { output } = await renderTemplate(<Inventory />, { formatter: xmlFormatter });
    expect(output).toBe(
      '<message role="system">\n' +
        "<table><tr><th>Item</th><th>Qty</th></tr><tr><td>Bolts</td><td><strong>40</strong></td></tr><tr><td>Nuts</td><td>12</td></tr></table>\n" +
        "</message>",
    );
  });

  it("lower to pipe-separated rows under text", async () => {
    const { output } = await renderTemplate(<Inventory />, { formatter: textFormatter });
    expect(output).toBe("system: Item | Qty\nBolts | 40\nNuts | 12\n\n");
  });
});
