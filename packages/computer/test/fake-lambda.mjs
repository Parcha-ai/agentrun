import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { connect } from "node:net";
import ssh2 from "ssh2";

export function offer(name, regions, cents = 379) {
	return {
		instance_type: { name, price_cents_per_hour: cents, specs: { vcpus: 26, memory_gib: 225, gpus: 1 } },
		regions_with_capacity_available: regions.map((name) => ({ name })),
	};
}

export function fakeLambda() {
	const saved = new Map();
	const f = {
		now: Date.parse("2026-01-01T00:00:00Z"),
		keys: [], reads: [], launches: [], killed: [], instances: [], failures: [],
		types: { gpu_1x_h100_pcie: offer("gpu_1x_h100_pcie", ["west", "east"]) },
	};
	f.options = {
		apiKey: "fake-test-key", ssh2,
		now: () => f.now, sleep: async (ms) => { f.now += ms; },
		secrets: {
			get: async (name) => saved.get(name),
			putIfAbsent: async (name, value) => {
				const old = saved.get(name);
				if (old === undefined) saved.set(name, value);
				return old ?? value;
			},
		},
		fetch: async (url, init) => {
			const { pathname, searchParams } = new URL(url);
			const path = pathname.slice("/api/v1".length);
			assert.equal(new Headers(init.headers).get("authorization"), "Bearer fake-test-key");
			assert.equal(init.redirect, "error");
			const body = init.body && JSON.parse(init.body);
			const ok = (data, more) => Response.json({ data, ...more });
			f.reads.push({ path, at: f.now });
			if (path === "/instance-types") return ok(f.types);
			if (path === "/ssh-keys") {
				if (!body) return ok(f.keys);
				f.keys.push(body);
				return ok(body);
			}
			if (path === "/instance-operations/launch") {
				assert.equal(init.method, "POST");
				f.launches.push({ ...body, at: f.now });
				const failure = f.failures.shift();
				if (failure) return Response.json({ error: { code: failure } }, { status: 400 });
				const id = String(1 + f.instances.length);
				f.instances.push({ id, status: f.status ?? "active", ip: "192.0.2.7", tags: body.tags, name: body.name,
					instance_type: f.types[body.instance_type_name].instance_type });
				return ok({ instance_ids: [id] });
			}
			if (path === "/instances") {
				const index = Number(searchParams.get("page_token") ?? 0);
				return ok(f.instances.slice(index, index + 1), index + 1 < f.instances.length ? { page_token: String(index + 1) } : {});
			}
			if (path.startsWith("/instances/")) {
				const row = f.instances.find(({ id }) => path === "/instances/" + id);
				return row ? ok(row) : Response.json({}, { status: 404 });
			}
			assert.equal(path, "/instance-operations/terminate");
			assert.equal(init.method, "POST");
			f.killed.push(...body.instance_ids);
			f.instances = f.instances.filter(({ id }) => !body.instance_ids.includes(id));
			return ok({ terminated_instances: [] });
		},
	};
	return f;
}

// A guest that upgrades and echoes one short masked WebSocket text frame.
function echo(channel, log) {
	let pending = Buffer.alloc(0);
	let upgraded = false;
	channel.on("data", (chunk) => {
		pending = Buffer.concat([pending, chunk]);
		if (!upgraded) {
			const end = pending.indexOf("\r\n\r\n");
			if (end < 0) return;
			log.request = pending.toString("latin1", 0, end);
			const key = /\r\nsec-websocket-key: *(\S+)/i.exec(log.request)?.[1];
			if (!key || !/\r\nupgrade: *websocket/i.test(log.request) || !/\r\nconnection: *upgrade/i.test(log.request)) {
				return channel.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
			}
			const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
			const headers = Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
			// Send the first frame in the same write as the handshake.
			channel.write(Buffer.concat([headers, Buffer.from([0x81, 5]), Buffer.from("ready")]));
			pending = pending.subarray(end + 4);
			upgraded = true;
		}
		if (pending.length < 6) return;
		const length = pending[1] & 127;
		if (pending[0] !== 0x81 || !(pending[1] & 128) || length > 125) return channel.end();
		if (pending.length < 6 + length) return;
		const text = pending.subarray(6, 6 + length).map((byte, i) => byte ^ pending[2 + i % 4]);
		channel.write(Buffer.concat([Buffer.from([0x81, length]), text]));
		pending = pending.subarray(6 + length);
	});
}


export async function listen(t, hostKey, log) {
	const server = new ssh2.Server({ hostKeys: [hostKey] }, (client) => {
		client.on("error", () => {});
		client.on("authentication", (auth) => {
			log.users.push(auth.username);
			if (auth.method === "publickey" && auth.key.data.equals(log.publicKey)) auth.accept();
			else auth.reject();
		});
		client.on("session", (accept) => accept().on("exec", (yes, _no, { command }) => {
			log.commands.push(command);
			const channel = yes();
			if (log.exec) return log.exec(command, channel);
			channel.exit(0);
			channel.end();
		}));
		client.on("tcpip", (accept, _no, info) => {
			log.destinations.push([info.destIP, info.destPort]);
			const channel = accept();
			if (log.echo) return echo(channel, log);
			channel.once("data", (request) => {
				log.request = request.toString();
				channel.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
			});
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	return (host, port) => {
		assert.deepEqual([host, port], ["192.0.2.7", 22]);
		const socket = connect(server.address().port, "127.0.0.1");
		log.closed = new Promise((resolve) => socket.once("close", resolve));
		log.disconnect = async () => {
			const closed = once(socket, "close");
			socket.destroy();
			await closed;
		};
		return socket;
	};
}
