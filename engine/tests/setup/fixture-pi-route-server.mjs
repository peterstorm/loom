/** The fixture Pi route's server, on a thread of its own (`fixture-pi-route.ts`). Lists the one model it is given, and posts its port once it listens. */
import { createServer } from "node:http";
import { parentPort, workerData } from "node:worker_threads";

const server = createServer((request, response) => {
  const listed = request.url === "/v1/models";
  response.writeHead(listed ? 200 : 404, { "content-type": "application/json" });
  response.end(JSON.stringify(listed ? { object: "list", data: [{ id: workerData.model, object: "model" }] } : {}));
});
server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
