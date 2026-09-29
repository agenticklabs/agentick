/** @jsxImportSource agentick */
import {
  Audio,
  Code,
  Image,
  Message,
  messages,
  Section,
  System,
  Text,
  Timeline,
  User,
  Video,
} from "agentick";

import { call, clip, order, photo, snippet, spec } from "./blocks.js";

export const blocksJsx = () => (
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
      {({ entries }) => [
        messages(entries),
        <User key="listen">
          Listen to this.
          <Audio source={call} />
        </User>,
      ]}
    </Timeline>
    <User>
      What's in this photo?
      <Image source={photo} />
      <Video source={clip} />
    </User>
  </>
);

export const customTagJsx = () => (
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

export const nestedBlockJsx = () => (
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

export const messageJsx = () => (
  <>
    <Timeline />
    <Message role="user" id="note">
      Also: <Text>there</Text>
    </Message>
  </>
);
