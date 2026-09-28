import { Knobs, Message, Section, System, Timeline, Tool, useKnob } from "agentick/react";

import { knobDescription, searchFlights, style } from "./shared.js";

export function ReactAgent() {
  const [verbose] = useKnob("verbose", false, { description: knobDescription });
  return (
    <>
      <System>You are a travel assistant.</System>
      <Section id="style" title="Style">
        {style(verbose)}
      </Section>
      <Tool definition={searchFlights} />
      <Timeline>
        {({ entries }) => (
          <>
            <Section id="turns" title="Conversation">
              {`${entries.length} entries`}
            </Section>
            {entries.map((entry) => (
              <Message key={entry.message.id} {...entry.message} />
            ))}
          </>
        )}
      </Timeline>
      <Knobs />
    </>
  );
}

export const reactRoot = <ReactAgent />;
