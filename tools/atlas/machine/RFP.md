# Request for proposals: seeing agentick

We are inviting a small number of studios to propose how a software framework could be seen, explored and understood. We want your vision, not a critique of anything we have built. Please do not look at any existing prototype in this repository (`tools/atlas/machine.html`, `tools/atlas/machine/*`, screenshots); we will show you our current work in a second round.

## The client

agentick is a TypeScript framework for building AI agents. Its author's north star: **agentick is a substrate, like a browser.** The tick loop and the durable log are its event loop. An agent is an application, built almost entirely inside a compiler runtime the way a web app is built in the browser: what the model sees is the UI, state is state, tools are handlers. At the centre of it all is the model call.

## What we want to make

An explorable, visual, interactive representation of the whole framework, from 20,000 feet (apps, sessions, providers, clients) down to street level (one function on one line), that:

- makes the mental model click for a newcomer in minutes, and stays useful to the author every day;
- shows the parts with shape, size and dimension, and how they couple;
- shows how things move: a message in, a tick of the loop, the model call, tools, results flowing back into the next render, output streaming to the person, an agent pausing to ask a person and waiting (durably, across disconnects), a crash and a resume, a fork;
- maps every part and every moment to the real code;
- is navigable by an AI assistant too (it can drive the view, point at things, play a path).

It runs locally in a browser, against data extracted from the codebase. Shapes and detail should be derived from the code wherever possible, not illustrated by hand, so the picture cannot drift from the truth.

## The system, briefly

Read what you need; this is the material.

- `docs/site/atlas/concepts.json`: the framework's concepts, each defined and bound to code.
- `docs/site/atlas/curated.json`: layers, subsystems, lifecycles (state machines, as mermaid), request paths step by step with file:line, and findings.
- `tools/atlas/README.md` and `tools/atlas/extract.mjs`: what can be extracted from the code (packages, files, classes, functions with complexity, commands, slots, wire methods, Effect/Promise crossings, TODOs, imports).
- The packages themselves: `packages/*/README.md`. Start with `compiler`, `loop-executor`, `model-executor`, `timeline`, `session`, `tool-executor`, `elicitation`, `gateway`.

The key ideas to make visible:

1. **The tick.** The loop runs ticks: render the agent, resolve the model, call it, dispatch tools, apply results, settle, decide whether to go again.
2. **The compiler.** The agent is a tree (JSX or functions). Each tick the compiler renders it and folds it into one request: context, tools, model. It is the most important part and the hardest to picture.
3. **The model call.** Hooks, screens, the provider adapter, the provider. The centre.
4. **The durable log (timeline).** Every result is appended; the next render reads it. The loop closes through the log; there is no hidden memory. Replay, resume and forks are properties of the log.
5. **Out to the person.** Deltas ride a bus to the gateway, through a transport, to a client. Asks (elicitation) suspend the execution until a person answers.
6. **Interception everywhere.** Every operation is a declared command with before/after hooks and guards.

## A note from the author

"Part of me was thinking of the tape running in the back. It's so difficult for me to describe what I am seeing in my mind." Take that as a seed, not a spec: the durable log as something always present behind everything else. Tell us what you make of it.

## What to send us

Plain language, specific enough to build. About 1200 to 1800 words, plus sketches.

1. **The idea.** Your concept in one sentence, and why it fits this framework in particular.
2. **The world.** The metaphor or visual system, and how it scales from the whole system to one line of code. Name your zoom levels.
3. **The six ideas above,** each: how it looks, how it moves.
4. **The tape.** Your interpretation of the author's note.
5. **Signature moments.** Two or three beats a viewer will remember, each tied to a real concept.
6. **Craft.** Visual language (form, material, light, colour, type, motion, sound if any), interaction model, camera.
7. **Sketches.** ASCII layouts of the key screens.
8. **First build.** What you would make first to prove it, and the biggest risk.

Return the proposal as your final message.
