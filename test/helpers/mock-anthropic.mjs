import { createServer } from "node:http";

// A stand-in for the Anthropic Messages API: asks Claude Code to call each
// scripted tool once, records the tool results it sends back, then ends.
// Tool inputs may name a key of `paths`, filled in once the folder exists.
export async function mockAnthropic(
  toolCalls,
  finalText = "{}",
  { limited = false } = {},
) {
  const results = [];
  const paths = {};
  const pending = [...toolCalls];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      if (request.method !== "POST" || !request.url.startsWith("/v1/messages"))
        return response.writeHead(200).end("{}");
      if (limited)
        return response
          .writeHead(429, {
            "content-type": "application/json",
            "x-should-retry": "false",
          })
          .end(
            JSON.stringify({
              type: "error",
              error: { type: "rate_limit_error", message: "usage limit" },
            }),
          );
      const { messages = [] } = JSON.parse(body || "{}");
      for (const message of messages)
        if (Array.isArray(message.content))
          for (const part of message.content)
            if (
              part.type === "tool_result" &&
              !results.some((result) => result.id === part.tool_use_id)
            )
              results.push({
                id: part.tool_use_id,
                isError: Boolean(part.is_error),
                content: JSON.stringify(part.content),
              });
      const next = pending.shift();
      const id = `toolu_${results.length}_${pending.length}`;
      const block = next
        ? { type: "tool_use", id, name: next.name, input: {} }
        : { type: "text", text: "" };
      const delta = next
        ? {
            type: "input_json_delta",
            partial_json: JSON.stringify(
              Object.fromEntries(
                Object.entries(next.input).map(([key, value]) => [
                  key,
                  paths[value] ?? value,
                ]),
              ),
            ),
          }
        : { type: "text_delta", text: finalText };
      const events = [
        [
          "message_start",
          {
            message: {
              id: `msg_${id}`,
              type: "message",
              role: "assistant",
              model: "mock",
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            },
          },
        ],
        ["content_block_start", { index: 0, content_block: block }],
        ["content_block_delta", { index: 0, delta }],
        ["content_block_stop", { index: 0 }],
        [
          "message_delta",
          {
            delta: {
              stop_reason: next ? "tool_use" : "end_turn",
              stop_sequence: null,
            },
            usage: { output_tokens: 1 },
          },
        ],
        ["message_stop", {}],
      ];
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        events
          .map(
            ([type, data]) =>
              `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
          )
          .join(""),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    results,
    paths,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
