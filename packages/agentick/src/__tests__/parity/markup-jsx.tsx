/** @jsxImportSource agentick */
import { Section, System, Timeline } from "agentick";

export const misplacedJsx = () => (
  <>
    <Section id="notes">Notes.</Section>
    <Timeline />
    <System>Late rule.</System>
  </>
);

export const tableJsx = () => (
  <>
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
            <td>40</td>
          </tr>
        </tbody>
      </table>
    </System>
    <Timeline />
  </>
);
