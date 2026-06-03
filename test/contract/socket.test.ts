import { test, expect } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unlinkSync } from "node:fs";
import { requestOnce } from "../../src/contract/socket.ts";

// Regression pin: `requestOnce` must round-trip a request/response over a Unix
// domain socket *under Bun*. The original implementation used node:net
// (`createConnection` + `socket.end(payload)`), which silently fails on Bun —
// the payload is never delivered, the server reads zero bytes and closes, and the
// client gets an empty response. Real node works; Bun does not. The fix is
// `Bun.connect({unix}) + socket.shutdown()`. This test fails against the node:net
// implementation and passes against the Bun.connect one.

function uniqueSocketPath(): string {
  // Date.now()/Math.random() are fine in a test (this is not a workflow script).
  return join(tmpdir(), `podium-sock-test-${Date.now()}-${Math.random().toString(36).slice(2)}.sock`);
}

test("requestOnce delivers the request and reads the reply over a Unix socket (Bun)", async () => {
  const path = uniqueSocketPath();
  let received = "";

  const server = Bun.listen({
    unix: path,
    socket: {
      data(socket, bytes) {
        received += Buffer.from(bytes).toString("utf8");
        // The test payload is a single small write; respond as soon as it lands,
        // mirroring supacode's "one message per connection → one reply" framing.
        socket.write(JSON.stringify({ ok: true, data: [{ surfaceID: "s-1" }] }));
        socket.flush();
        socket.end();
      },
    },
  });

  try {
    const response = await requestOnce(path, { query: "sessions" }, 2000);
    // The server actually received our payload (the core thing that was broken)...
    expect(received).toContain('"query":"sessions"');
    // ...and we parsed its reply back out.
    expect(response).toEqual({ ok: true, data: [{ surfaceID: "s-1" }] });
  } finally {
    server.stop();
    try {
      unlinkSync(path);
    } catch {
      // socket file already gone
    }
  }
});

test("requestOnce rejects on an empty reply", async () => {
  const path = uniqueSocketPath();
  const server = Bun.listen({
    unix: path,
    socket: {
      data(socket) {
        // Close without writing anything → client should surface the empty reply.
        socket.end();
      },
    },
  });

  try {
    await expect(requestOnce(path, { query: "sessions" }, 2000)).rejects.toThrow(/empty response/);
  } finally {
    server.stop();
    try {
      unlinkSync(path);
    } catch {
      // ignore
    }
  }
});
