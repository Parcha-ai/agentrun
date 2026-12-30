#if os(macOS)
@testable import ComputerdKit
@testable import ComputerdMac
import CryptoKit
import Foundation
import Network
import XCTest

/// A server on this machine that takes a driver's sockets and reads the bytes themselves: "text", "close 4410", "end" (the
/// connection ended). It answers a close with the same, as a server does.
private final class FakeServer: @unchecked Sendable {
	private let queue = DispatchQueue(label: "server")
	private var listener: NWListener?
	private var lines: [NWConnection] = []
	private var got: [[String]] = []
	private var order: [String] = []
	private var held: [Data] = []
	private(set) var port: UInt16 = 0

	private var closes: UInt16?
	/// After its first socket it takes the others and says nothing on them.
	var deaf = false
	/// These sockets are ended as soon as they come.
	var away: ClosedRange<Int>?

	/// first: sent on each socket as soon as it is open. closes: instead, the first socket is closed with this code.
	func start(port wanted: UInt16 = 0, first: String, closes code: UInt16? = nil) throws {
		closes = code
		let parameters = NWParameters.tcp
		parameters.allowLocalEndpointReuse = true
		let made = try NWListener(using: parameters, on: wanted == 0 ? .any : NWEndpoint.Port(rawValue: wanted)!)
		let ready = DispatchSemaphore(value: 0)
		made.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
		made.newConnectionHandler = { [self] line in
			lines.append(line)
			got.append([])
			held.append(Data())
			line.start(queue: queue)
			if away?.contains(lines.count - 1) == true { return line.forceCancel() }
			hear(line, lines.count - 1, first, open: false)
		}
		made.start(queue: queue)
		listener = made
		XCTAssertEqual(ready.wait(timeout: .now() + 10), .success, "the server listens")
		port = made.port!.rawValue
	}

	private func hear(_ line: NWConnection, _ n: Int, _ first: String, open: Bool) {
		line.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [self] data, _, done, error in
			held[n].append(data ?? Data())
			var open = open
			if !open, !(deaf && n > 0), let end = held[n].range(of: Data("\r\n\r\n".utf8)) {
				let asked = String(decoding: held[n][..<end.lowerBound], as: UTF8.self)
				let key = asked.split(separator: "\r\n").first { $0.lowercased().hasPrefix("sec-websocket-key:") }!.split(separator: ":", maxSplits: 1)[1].trimmingCharacters(in: .whitespaces)
				let accept = Data(Insecure.SHA1.hash(data: Data((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").utf8))).base64EncodedString()
				let answer = "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: \(accept)\r\nSec-WebSocket-Protocol: \(Attach.subprotocol)\r\n\r\n"
				let own = n == 0 ? closes : nil
				line.send(content: Data(answer.utf8) + (own.map { frame(8, Data([UInt8($0 >> 8), UInt8($0 & 255)])) } ?? frame(1, Data(first.utf8))), completion: .idempotent)
				held[n] = Data(held[n][end.upperBound...])
				open = true
			}
			if open { while let (code, body) = take(&held[n]) {
				switch code {
				case 1: got[n].append("text")
				case 8:
					order.append("\(n) close")
					got[n].append("close \(body.count < 2 ? "with no code" : "\(Int(body[0]) << 8 | Int(body[1]))")")
					if n > 0 || closes == nil { line.send(content: frame(8, Data(body)), completion: .idempotent) }
				case 9: line.send(content: frame(10, Data(body)), completion: .idempotent)
				default: break
				}
			} }
			if done || error != nil {
				order.append("\(n) end")
				return got[n].append("end")
			}
			hear(line, n, first, open: open)
		}
	}

	private func frame(_ code: UInt8, _ body: Data) -> Data {
		body.count < 126 ? Data([0x80 | code, UInt8(body.count)]) + body : Data([0x80 | code, 126, UInt8(body.count >> 8), UInt8(body.count & 255)]) + body
	}

	/// The next whole frame of the client's: its opcode, and its body with the mask off.
	private func take(_ bytes: inout Data) -> (UInt8, [UInt8])? {
		let b = [UInt8](bytes)
		guard b.count >= 6 else { return nil }
		var at = 2, size = Int(b[1] & 127)
		if size >= 126 {
			let wide = size == 126 ? 2 : 8
			guard b.count >= 2 + wide else { return nil }
			size = b[2..<(2 + wide)].reduce(0) { $0 << 8 | Int($1) }
			at = 2 + wide
		}
		guard b.count >= at + 4 + size else { return nil }
		let mask = Array(b[at..<(at + 4)])
		let body = (0..<size).map { b[at + 4 + $0] ^ mask[$0 % 4] }
		bytes = Data(b[(at + 4 + size)...])
		return (b[0] & 15, body)
	}

	/// What came on each socket.
	var seen: [[String]] { queue.sync { got } }
	/// Closes and ends of all sockets, in the order they came.
	var ends: [String] { queue.sync { order } }
	/// The same without the connections' ends, which come when they come.
	var said: [[String]] { seen.map { $0.filter { $0 != "end" } } }

	/// The server closes socket n.
	func close(_ n: Int, _ code: UInt16) {
		queue.sync { lines[n].send(content: frame(8, Data([UInt8(code >> 8), UInt8(code & 255)])), completion: .idempotent) }
	}

	func stop() {
		queue.sync {
			listener?.cancel()
			for line in lines { line.forceCancel() }
		}
	}
}

private final class Press: @unchecked Sendable {
	weak var on: AttachClient?
	/// The client's first word is that its line is open.
	let opened = DispatchSemaphore(value: 0)
	func now() {
		XCTAssertEqual(opened.wait(timeout: .now() + 10), .success, "the line opens")
		on?.stopByPerson()
	}
}

/// What the window was told, in order.
private final class Words: @unchecked Sendable {
	private let lock = NSLock()
	private var all: [String] = []
	func add(_ one: String) { lock.withLock { all.append(one) } }
	var told: [String] { lock.withLock { all } }
}

/// The person's Stop, as a server gets it.
final class StopTests: XCTestCase {
	private let hello = #"{"jsonrpc":"2.0","id":1,"method":"hello","params":{}}"#

	private func until(_ what: String, _ seconds: Double = 10, on server: FakeServer? = nil, _ ok: () -> Bool) async {
		let end = Date().addingTimeInterval(seconds)
		while !ok() {
			if Date() > end { return XCTFail("never saw: \(what); it saw \(server?.seen ?? [])") }
			try? await Task.sleep(nanoseconds: 20_000_000)
		}
	}

	private func running(_ mark: String, as name: String = "sleep") -> Int {
		let ps = Process(), out = Pipe()
		ps.executableURL = URL(fileURLWithPath: "/bin/ps")
		ps.arguments = ["-axo", "command="]
		ps.standardOutput = out
		try? ps.run()
		let text = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
		return text.split(separator: "\n").filter { $0 == "\(name) \(mark)" }.count
	}

	private func client(_ port: UInt16, paused: Bool = false, untold: Bool = false, told: @escaping @Sendable () -> Void = {}) -> AttachClient {
		AttachClient(settings: AttachSettings(server: "http://127.0.0.1:\(port)", computer: "c1"), token: "t", paused: paused, untold: untold, makeDriver: { MacPlatform.driver(.attached) }, onTold: told) { _ in }
	}

	func testStopEndsTheLineAndTellsTheServer4410OnOneThatAnswersNothing() async throws {
		let server = FakeServer()
		try server.start(first: hello)
		defer { server.stop() }
		let told = expectation(description: "told")
		let one = client(server.port) { told.fulfill() }
		one.start()
		await until("the hello's answer") { server.said.first == ["text"] }
		one.stopByPerson()
		await until("the stop on a line of its own", on: server) { server.said == [["text"], ["close 4410"]] }
		await fulfillment(of: [told], timeout: 5)
		try await Task.sleep(nanoseconds: 2_500_000_000)
		XCTAssertEqual(server.said.count, 2, "stopped, it dials no more")
	}

	private func listened(_ port: UInt16, _ words: Words) -> AttachClient {
		AttachClient(settings: AttachSettings(server: "http://127.0.0.1:\(port)", computer: "c1"), token: "t", makeDriver: { MacPlatform.driver(.attached) }) { words.add($0) }
	}

	func testALineTheServerMovedIsBackInASecondAndNobodyIsTold() async throws {
		let server = FakeServer(), words = Words()
		try server.start(first: hello)
		defer { server.stop() }
		let one = listened(server.port, words)
		one.start()
		defer { one.stop() }
		for n in 0..<3 {
			await until("line \(n)", on: server) { server.seen.count == n + 1 && server.seen[n].first == "text" }
			server.close(n, 4411)
			await until("the dial after move \(n)", 1.8, on: server) { server.seen.count == n + 2 }
		}
		await until("the last line", on: server) { server.seen.last?.first == "text" }
		XCTAssertEqual(Set(words.told), ["Connected"])
	}

	func testAMovedLineThatIsNotBackIsSaid() async throws {
		let server = FakeServer(), words = Words()
		server.deaf = true
		try server.start(first: hello)
		defer { server.stop() }
		let one = listened(server.port, words)
		one.start()
		defer { one.stop() }
		await until("the hello's answer", on: server) { server.seen.first?.first == "text" }
		server.close(0, 4411)
		await until("the second dial", 1.8, on: server) { server.seen.count == 2 }
		XCTAssertEqual(words.told, ["Connected"], "not said for that second")
		await until("that it is not connected", 6, on: server) { words.told == ["Connected", "Not connected. Trying again…"] }
	}

	func testADialThatFailsAfterAMoveIsNotSaidWithinTheFiveSeconds() async throws {
		let server = FakeServer(), words = Words()
		server.away = 1...1
		try server.start(first: hello)
		defer { server.stop() }
		let one = listened(server.port, words)
		one.start()
		defer { one.stop() }
		await until("the hello's answer", on: server) { server.seen.first?.first == "text" }
		server.close(0, 4411)
		await until("the third dial's line", 4.5, on: server) { server.seen.count == 3 && server.seen[2].first == "text" }
		// Past the five seconds: that word is off with the line.
		try await Task.sleep(nanoseconds: 5_500_000_000)
		XCTAssertEqual(Set(words.told), ["Connected"])
	}

	func testDialsThatGoOnFailingAfterAMoveAreSaidAfterFiveSeconds() async throws {
		let server = FakeServer(), words = Words()
		server.away = 1...99
		try server.start(first: hello)
		defer { server.stop() }
		let one = listened(server.port, words)
		one.start()
		defer { one.stop() }
		await until("the hello's answer", on: server) { server.seen.first?.first == "text" }
		server.close(0, 4411)
		await until("the third dial", 4.5, on: server) { server.seen.count >= 3 }
		XCTAssertEqual(words.told, ["Connected"], "said before the five seconds")
		await until("that it is not connected", 6, on: server) { words.told.dropFirst().first == "Not connected. Trying again…" }
	}

	func testAStopPressedWhileALineIsMovedEndsItAndIsTold() async throws {
		let server = FakeServer(), words = Words()
		try server.start(first: hello)
		defer { server.stop() }
		let one = listened(server.port, words)
		one.start()
		await until("the hello's answer", on: server) { server.seen.first?.first == "text" }
		server.close(0, 4411)
		await until("the line's end", 0.7, on: server) { server.ends.contains("0 end") }
		one.stopByPerson()
		await until("the stop", on: server) { server.said.last == ["close 4410"] }
		try await Task.sleep(nanoseconds: 2_500_000_000)
		XCTAssertEqual(server.said.count, 2, "stopped, it dials no more: \(server.said)")
		XCTAssertEqual(server.said.last, ["close 4410"])
	}

	func testAStopPressedWithNoServerIsToldAtTheNextContact() async throws {
		let first = FakeServer()
		try first.start(first: hello)
		let port = first.port
		let one = client(port)
		one.start()
		await until("the hello's answer") { first.said.first == ["text"] }
		first.stop()
		try await Task.sleep(nanoseconds: 300_000_000)
		one.stopByPerson()
		try await Task.sleep(nanoseconds: 500_000_000)
		let back = FakeServer()
		try back.start(port: port, first: hello)
		defer { back.stop() }
		await until("the stop", 25, on: back) { back.said == [["close 4410"]] }
	}

	func testAllowedAgainBeforeTheServerHeardItIsToldFirstAndThenAttaches() async throws {
		let server = FakeServer()
		try server.start(first: hello)
		defer { server.stop() }
		let one = client(server.port, untold: true)
		one.start()
		defer { one.stop() }
		// Told once more where the server's answer to the close was not seen: it does nothing the second time.
		await until("an answer", on: server) { server.said.last == ["text"] }
		XCTAssertEqual(server.said.first, ["close 4410"], "the stop comes first")
		XCTAssertFalse(server.said.dropLast().joined().contains("text"), "and until it is told nothing is answered: \(server.said)")
	}

	/// A server that closes for a reason of its own has not heard the Stop, whichever came first.
	func testAServersOwnCloseIsNoAnswerToTheStop() async throws {
		for code in [1001, 1012, 4401, 4426] as [UInt16] {
			let server = FakeServer()
			try server.start(first: hello, closes: code)
			defer { server.stop() }
			let settings = AttachSettings(server: "http://127.0.0.1:\(server.port)", computer: "c1")
			let first = await TellStopped.tell(settings, token: "t"), second = await TellStopped.tell(settings, token: "t")
			XCTAssertFalse(first, "closed with \(code)")
			XCTAssertTrue(second, "the next contact")
			XCTAssertEqual(server.said.last, ["close 4410"])
		}
	}

	func testStoppedBeforeARestartAndToldItDoesNotDial() async throws {
		let server = FakeServer()
		try server.start(first: hello)
		defer { server.stop() }
		client(server.port, paused: true).start()
		try await Task.sleep(nanoseconds: 1_500_000_000)
		XCTAssertEqual(server.said, [])
	}

	/// A program that left its command's group and session is still this app's to end. Tried on a stand-in for the app that is
	/// responsible for itself, as Computerd is: here the tests' own runner is responsible, and all that it runs.
	func testAProgramInASessionOfItsOwnIsFoundAndEnded() async throws {
		typealias Disclaim = @convention(c) (UnsafeMutablePointer<posix_spawnattr_t?>, Int32) -> Int32
		let disclaim = unsafeBitCast(try XCTUnwrap(dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_spawnattrs_setdisclaim")), to: Disclaim.self)
		let mark = "62\(Int.random(in: 10_000...99_999))"
		var attr: posix_spawnattr_t?
		posix_spawnattr_init(&attr)
		defer { posix_spawnattr_destroy(&attr) }
		XCTAssertEqual(disclaim(&attr, 1), 0)
		let words = ["/usr/bin/perl", "-MPOSIX", "-e", "unless (fork) { exit if fork; POSIX::setsid(); exec qw(sleep \(mark)) } sleep 60"]
		let argv = words.map { strdup($0) } + [nil]
		defer { for one in argv { free(one) } }
		var app: pid_t = 0
		XCTAssertEqual(posix_spawn(&app, words[0], nil, &attr, argv, environ), 0)
		defer { kill(app, SIGKILL) }
		await until("the program") { self.running(mark) == 1 }
		XCTAssertEqual(Leftovers.of(app).count, 1)
		await Leftovers.end(of: app)
		XCTAssertEqual(running(mark), 0)
		XCTAssertEqual(kill(app, 0), 0, "the app itself goes on")
		XCTAssertEqual(Leftovers.of(getpid()), [], "an app that another one is responsible for ends nothing of that one's")
	}

	/// Pressed when a line has just opened and nothing works on it yet, so that there is nothing to end: it goes all the same.
	func testAStopPressedAsALineOpensLeavesNoneUp() async throws {
		let server = FakeServer()
		try server.start(first: hello)
		defer { server.stop() }
		let press = Press()
		let one = AttachClient(settings: AttachSettings(server: "http://127.0.0.1:\(server.port)", computer: "c1"), token: "t", makeDriver: {
			press.now()
			return MacPlatform.driver(.attached)
		}) { _ in press.opened.signal() }
		press.on = one
		one.start()
		await until("the stop", on: server) { server.said.contains(["close 4410"]) }
		await until("the end of every line", on: server) { server.seen.allSatisfy { $0.contains("end") } }
		XCTAssertFalse(server.said.joined().contains("text"), "nothing is answered: \(server.said)")
	}

	/// Whoever quits while an agent is at work takes it to be over: so it is, and nothing dials again.
	func testQuitEndsACommandAndWhatItLeftBehind() async throws {
		let mark = "65\(Int.random(in: 10_000...99_999))"
		let server = FakeServer()
		try server.start(first: #"{"jsonrpc":"2.0","id":1,"method":"exec.run","params":{"argv":["/bin/sh","-c","nohup sleep \#(mark) >/dev/null 2>&1 & (sleep \#(mark) &) ; sleep \#(mark)"],"timeoutMs":60000}}"#)
		defer { server.stop() }
		let one = AttachClient(settings: AttachSettings(server: "http://127.0.0.1:\(server.port)", computer: "c1"), token: "t", makeDriver: { MacPlatform.driver(.local) }) { _ in }
		one.start()
		await until("the three commands") { self.running(mark) == 3 }
		await one.quit()
		XCTAssertEqual(running(mark), 0, "all of it has ended when quit answers")
		try await Task.sleep(nanoseconds: 1_500_000_000)
		XCTAssertEqual(server.said.count, 1, "it dials no more")
		XCTAssertFalse(server.said.joined().contains("text"), "the ended command is not answered: \(server.said)")
	}

	/// The computer was removed at the server: what an agent runs here ends with it, and nothing dials again.
	func testRemovedAtTheServerEndsACommandAndWhatItLeftBehind() async throws {
		let mark = "64\(Int.random(in: 10_000...99_999))"
		let server = FakeServer()
		try server.start(first: #"{"jsonrpc":"2.0","id":1,"method":"exec.run","params":{"argv":["/bin/sh","-c","nohup sleep \#(mark) >/dev/null 2>&1 & (sleep \#(mark) &) ; sleep \#(mark)"],"timeoutMs":60000}}"#)
		defer { server.stop() }
		AttachClient(settings: AttachSettings(server: "http://127.0.0.1:\(server.port)", computer: "c1"), token: "t", makeDriver: { MacPlatform.driver(.local) }) { _ in }.start()
		await until("the three commands") { self.running(mark) == 3 }
		server.close(0, 4401)
		await until("their end", 8) { self.running(mark) == 0 }
		try await Task.sleep(nanoseconds: 1_500_000_000)
		XCTAssertEqual(server.said.count, 1, "it dials no more")
	}

	/// The server can't be told: the Mac is stopped all the same, and the old line goes without waiting for it for ever.
	func testStopEndsACommandWhenTheServerHearsNothing() async throws {
		let mark = "63\(Int.random(in: 10_000...99_999))"
		let server = FakeServer()
		server.deaf = true
		try server.start(first: #"{"jsonrpc":"2.0","id":1,"method":"exec.run","params":{"argv":["/bin/sleep","\#(mark)"],"timeoutMs":60000}}"#)
		defer { server.stop() }
		let one = AttachClient(settings: AttachSettings(server: "http://127.0.0.1:\(server.port)", computer: "c1"), token: "t", makeDriver: { MacPlatform.driver(.local) }) { _ in }
		one.start()
		defer { one.stop() }
		// What /bin/sleep is called in ps.
		func running() -> Bool { self.running(mark, as: "/bin/sleep") == 1 }
		await until("the command") { running() }
		one.stopByPerson()
		await until("its end", 3) { !running() }
		await until("the old line's end", 8, on: server) { server.ends.contains("0 end") }
		XCTAssertEqual(server.said.first, [], "nothing was answered on it")
	}

	/// What a command started ends with the Stop: in the background, and sent away from its shell.
	func testStopEndsACommandAndWhatItLeftBehind() async throws {
		let mark = "61\(Int.random(in: 10_000...99_999))"
		let server = FakeServer()
		try server.start(first: #"{"jsonrpc":"2.0","id":1,"method":"exec.run","params":{"argv":["/bin/sh","-c","nohup sleep \#(mark) >/dev/null 2>&1 & (sleep \#(mark) &) ; sleep \#(mark)"],"timeoutMs":60000}}"#)
		defer { server.stop() }
		let one = AttachClient(settings: AttachSettings(server: "http://127.0.0.1:\(server.port)", computer: "c1"), token: "t", makeDriver: { MacPlatform.driver(.local) }) { _ in }
		one.start()
		await until("the three commands") { self.running(mark) == 3 }
		one.stopByPerson()
		await until("their end", 8) { self.running(mark) == 0 }
		// The run's call is still open there when the Stop comes, so it waits for it: nobody reads of a lost line first.
		await until("the old line's end", on: server) { server.ends.contains("0 end") }
		XCTAssertEqual(server.ends.first, "1 close", "\(server.ends)")
		XCTAssertEqual(server.said, [[], ["close 4410"]], "the call that was ended is not answered")
	}
}
#endif
