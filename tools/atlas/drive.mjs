#!/usr/bin/env node
// Point the open atlas page at something, or read what it shows.
//   node tools/atlas/drive.mjs view
//   node tools/atlas/drive.mjs show packages/session/src/harness.ts:3699 --caption "Execution starts here"
//   node tools/atlas/drive.mjs highlight tool-executor packages/tool/src/harness.ts concept:tools --caption "…"
//   node tools/atlas/drive.mjs path send-tick 6
//   node tools/atlas/drive.mjs caption "text" · tab hot · home · fit · clear
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const [, value] = args.splice(i, 2);
  return value;
};
const port = flag("port") ?? process.env.ATLAS_PORT ?? 4747;
const captionText = flag("caption");
const [action, ...rest] = args;
const base = `http://localhost:${port}`;

if (!action || action === "view") {
  const res = await fetch(`${base}/api/view`);
  console.log(await res.text());
  process.exit(0);
}

const command = { action };
if (captionText !== undefined) command.caption = captionText;
if (action === "show") command.target = rest[0];
else if (action === "highlight") command.targets = rest;
else if (action === "path")
  Object.assign(command, { flow: rest[0], step: rest[1] ? Number(rest[1]) : 1 });
else if (action === "caption") command.caption = rest.join(" ");
else if (action === "tab") command.tab = rest[0];

const res = await fetch(`${base}/api/drive`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(command),
});
const body = await res.json();
if (!res.ok) {
  console.error(body.error ?? res.status);
  process.exit(1);
}
console.log(`delivered to ${body.delivered} page(s)`);
