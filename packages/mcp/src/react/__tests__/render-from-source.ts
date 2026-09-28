import { createElement, Fragment } from "react";
import { createApp } from "@agentick/app/react";
import { Project } from "@agentick/compiler-react";
import { Resources } from "@agentick/resources/react";

import { McpServers } from "../index.js";
import { modelInput } from "./model-input.js";

const input = await modelInput((options) =>
  createApp(
    createElement(
      Fragment,
      null,
      createElement(McpServers),
      createElement(Resources),
      createElement(Project, { projectionKey: "timeline" }),
    ),
    options as never,
  ),
);
process.stdout.write(JSON.stringify(input).includes("kfy [connected]") ? "rendered" : "missing");
