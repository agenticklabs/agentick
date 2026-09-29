/** @jsxImportSource agentick/react */
import {
  Audio,
  Code,
  Image,
  Message,
  Section,
  System,
  Text,
  Timeline,
  User,
  Video,
} from "agentick/react";

import { call, clip, order, photo, snippet, spec } from "./blocks.js";

export const blocksReact = (
  <>
    <System>
      Answer from the reference.
      <Section id="reference" title="Reference">
        <Text>The order:</Text>
        <json data={order} />
        <Code language="typescript">{snippet}</Code>
        <document source={spec} title="Spec" />
      </Section>
    </System>
    <Timeline>
      {({ entries }) => (
        <>
          {entries.map((entry) => (
            <Message key={entry.message.id} {...entry.message} />
          ))}
          <User>
            Listen to this.
            <Audio source={call} />
          </User>
        </>
      )}
    </Timeline>
    <User>
      What's in this photo?
      <Image source={photo} />
      <Video source={clip} />
    </User>
  </>
);

export const customTagReact = (
  <>
    <System>
      Rules.
      <relevant-context source="rag" rank={2}>
        Note.
      </relevant-context>
    </System>
    <Timeline />
  </>
);

export const nestedBlockReact = (
  <>
    <System>
      Rules.
      <relevant-context source="rag">
        Note.
        <Image source={photo} />
      </relevant-context>
    </System>
    <Timeline />
  </>
);

export const messageReact = (
  <>
    <Timeline />
    <Message role="user" id="note">
      Also: <Text>there</Text>
    </Message>
  </>
);
