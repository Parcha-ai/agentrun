import Foundation
import XCTest
@testable import ComputerdKit
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

/// Pairing as the agent runs it (Pairer), and the local control call the command line and the window hand it over.
final class PairingTests: XCTestCase {
	var dir: String!
	let hello = HelloResult(os: "macos", osVersion: nil, kind: "desktop", arch: "arm64", groups: [], screen: nil, features: nil, device: nil)

	override func setUpWithError() throws {
		dir = NSTemporaryDirectory() + "pairing-\(UUID().uuidString.prefix(8))"
		try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
	}

	override func tearDownWithError() throws {
		try? FileManager.default.removeItem(atPath: dir)
	}

	func pairer(status: Int = 201, body: Data? = nil, keep: @escaping @Sendable (String, String) throws -> Void = { _, _ in }) -> Pairer {
		let answer = body ?? (try! Coders.encode(PairResult(computer: "cmp_1", token: "tok_1")))
		return Pairer(post: { _, _ in (status, answer) }, keep: keep, settingsPath: dir + "/attach.json")
	}

	func error(_ body: () async throws -> some Any) async -> RPCError? {
		do {
			_ = try await body()
			XCTFail("it did not throw")
		} catch let e as RPCError {
			return e
		} catch {
			XCTFail("\(error)")
		}
		return nil
	}

	func testAPairKeepsTheTokenAndTheServer() async throws {
		let kept = Box()
		let p = pairer(keep: { token, computer in kept.set("\(computer) \(token)") })
		let settings = try await p.pair(PairParams(server: "https://agentrun.example/", code: "k7pd-w3qx"), name: "vesper-mac", hello: hello)
		XCTAssertEqual(settings, AttachSettings(server: "https://agentrun.example", computer: "cmp_1"))
		XCTAssertEqual(kept.value, "cmp_1 tok_1")
		XCTAssertEqual(AttachSettings.load(dir + "/attach.json"), settings)
	}

	func testATokenThatCannotBeKeptAfterTheServerPairedSaysWhatToDo() async throws {
		let p = pairer(keep: { _, _ in throw RPCError.denied("the keychain refused the token: User interaction is not allowed.") })
		let e = await error { try await p.pair(PairParams(server: "https://agentrun.example", code: "K7PD-W3QX"), name: "vesper-mac", hello: hello) }
		XCTAssertEqual(e?.kind, .denied)
		let words = e?.message ?? ""
		XCTAssertTrue(words.contains("https://agentrun.example added this Mac as vesper-mac"), words)
		XCTAssertTrue(words.contains("couldn't be kept here (the keychain refused the token: User interaction is not allowed.)"), words)
		XCTAssertTrue(words.hasSuffix("remove vesper-mac, and add it again."), words)
		XCTAssertFalse(words.contains("tok_1"), "the words never hold the token")
		XCTAssertNil(AttachSettings.load(dir + "/attach.json"), "no server is kept without its token")
	}

	func testTheNameGivenIsTheOneToRemove() async throws {
		let p = pairer(status: 200, keep: { _, _ in throw RPCError.denied("no keychain") })
		let e = await error { try await p.pair(PairParams(server: "https://agentrun.example", code: "K7PD-W3QX", name: "Studio"), name: "vesper-mac", hello: hello) }
		XCTAssertTrue(e?.message.hasSuffix("remove Studio, and add it again.") ?? false, e?.message ?? "")
	}

	func testARefusedCodeKeepsNothing() async throws {
		let p = pairer(status: 404, body: Data(#"{"error":{"message":"no such pairing code"}}"#.utf8), keep: { _, _ in XCTFail("kept a token for a refused code") })
		let e = await error { try await p.pair(PairParams(server: "https://agentrun.example", code: "K7PD-W3QX"), name: "vesper-mac", hello: hello) }
		XCTAssertEqual(e?.kind, .denied)
		XCTAssertEqual(e?.message, "https://agentrun.example refused the code (404): no such pairing code")
		XCTAssertNil(AttachSettings.load(dir + "/attach.json"))
	}

	func testACodeOutOfTheAlphabetIsNeverSent() async throws {
		let p = Pairer(post: { _, _ in XCTFail("posted a code that is not one"); return (201, Data()) }, keep: { _, _ in }, settingsPath: dir + "/attach.json")
		let e = await error { try await p.pair(PairParams(server: "https://agentrun.example", code: "K7PD-W3Q0"), name: "vesper-mac", hello: hello) }
		XCTAssertEqual(e?.kind, .invalid)
	}

	func testAPersonsCodeNamesThemFirstAndIsPairedOnlyWithThem() async throws {
		let sent = Box()
		let asked = Pairer(post: { url, body in
			sent.set((sent.value ?? "") + url.path + " " + String(decoding: body, as: UTF8.self) + "\n")
			return url.path.hasSuffix("/owner") ? (200, Data(#"{"owner":"m1","account":"ada@example.com","place":"Personal"}"#.utf8)) : (201, Data(#"{"computer":"cmp_1","token":"tok_1","account":"ada@example.com","place":"Personal"}"#.utf8))
		}, keep: { _, _ in }, settingsPath: dir + "/attach.json")
		var p = PairParams(server: "https://api.agentrun.ai", code: "K7PD-W3QX")
		let whose = try await asked.owner(p)
		XCTAssertNil(whose.warning)
		XCTAssertEqual(whose.question, "This computer will work for ada@example.com, on AgentRun.\nWorkspace: Personal")
		XCTAssertEqual(sent.value, "/v2/owned-computers/pairings/owner {\"code\":\"K7PD-W3QX\"}\n")
		XCTAssertNil(AttachSettings.load(dir + "/attach.json"), "nothing is paired before the yes")
		let e = await error { try await asked.pair(p, name: "m", hello: hello) }
		XCTAssertEqual(e?.kind, .denied, "AgentRun's own server never pairs without the question")
		p.owner = whose.owner
		let settings = try await asked.pair(p, name: "m", hello: hello)
		XCTAssertTrue(sent.value!.contains("/v2/owned-computers/pair {") && sent.value!.contains(#""owner":"m1""#))
		XCTAssertEqual(settings.worksFor, "ada@example.com, on AgentRun\nWorkspace: Personal")
		XCTAssertEqual(AttachSettings.load(dir + "/attach.json"), settings)
	}

	func testAServerThatIsNotOursIsNamedBeforeAnythingElse() async throws {
		let p = PairParams(server: "https://api.agentrun.ai.example.com", code: "K7PD-W3QX")
		let turned = try await pairer(status: 200, body: Data(#"{"owner":"m1","account":"ada@example.com\u202E\n","place":"Personal"}"#.utf8)).owner(p)
		XCTAssertEqual(turned.warning, "This is not AgentRun's own server: api.agentrun.ai.example.com")
		XCTAssertEqual(turned.question, "This computer will work for ada@example.com, on api.agentrun.ai.example.com.\nWorkspace: Personal")
		let silent = try await pairer(status: 401).owner(p)
		XCTAssertNil(silent.owner)
		XCTAssertEqual(silent.question, "api.agentrun.ai.example.com does not say whose computer this becomes. Whoever runs it can use this Mac.")
		for server in ["http://api.agentrun.ai", "https://api.agentrun.ai:8443", "https://agentrun.ai", "https://api.agentrun.ai@example.com"] { XCTAssertFalse(AttachSettings.isOwn(server), server) }
		let e = await error { try await pairer(status: 401).owner(PairParams(server: "https://api.agentrun.ai", code: "K7PD-W3QX")) }
		XCTAssertEqual(e?.message, "This code is wrong, used, or has run out. Make a new one.")
	}

	func testACodeTheServerDoesNotKnowIsAWrongOneAtBothSteps() async throws {
		for status in [401, 404, 501] {
			let refused = pairer(status: status, body: Data(#"{"error":{"message":"not served here"}}"#.utf8), keep: { _, _ in XCTFail("kept a token for a refused code") })
			var p = PairParams(server: "https://api.agentrun.ai", code: "K7PD-W3QX")
			let first = await error { try await refused.owner(p) }
			XCTAssertEqual(first?.message, "This code is wrong, used, or has run out. Make a new one.", "\(status)")
			p.owner = "m1"
			let second = await error { try await refused.pair(p, name: "m", hello: hello) }
			XCTAssertEqual(second?.message, "This code is wrong, used, or has run out. Make a new one.", "\(status)")
			let foreign = try await refused.owner(PairParams(server: "https://agents.example.com", code: "K7PD-W3QX"))
			XCTAssertNil(foreign.owner, "\(status): another server is one that names nobody")
		}
		let broken = await error { try await pairer(status: 500).owner(PairParams(server: "https://api.agentrun.ai", code: "K7PD-W3QX")) }
		XCTAssertTrue(broken?.message.contains("(500)") ?? false, "a broken server is no wrong code")
	}

	/// One `computerd pair`: what is said, which calls the app gets, and why it stopped.
	private func line(_ whose: PairOwner, yes: Bool = false, types: String?) -> (said: String, calls: [String], owner: String?, stopped: String?) {
		var said = "", calls: [String] = [], owner: String?
		do {
			_ = try PairByLine.run(PairParams(server: whose.server, code: "K7PD-W3QX"), yes: yes, read: types.map { typed in { typed } }, say: { said += $0 + "\n" }) { method, params in
				calls.append(method)
				owner = params.owner
				return method == Control.owner ? try Coders.json(whose) : .object([:])
			}
			return (said, calls, owner, nil)
		} catch { return (said, calls, owner, (error as? RPCError)?.message) }
	}

	func testTheCommandLineAsksAboutAServerThatNamesNobody() {
		let foreign = PairOwner(server: "https://agents.example.com")
		let no = line(foreign, types: "n")
		XCTAssertEqual(no.calls, [Control.owner], "n: nothing is paired")
		XCTAssertTrue(no.said.hasPrefix("This is not AgentRun's own server: agents.example.com\nagents.example.com does not say whose computer this becomes."), no.said)
		XCTAssertEqual(line(foreign, types: "").calls, [Control.owner], "Return is no")
		XCTAssertEqual(line(foreign, types: "y").calls, [Control.owner, Control.pair])
		let nobody = line(foreign, types: nil)
		XCTAssertEqual(nobody.calls, [Control.owner])
		XCTAssertEqual(nobody.stopped, "not added: nobody can answer here, and --yes was not given")
		let script = line(foreign, yes: true, types: nil)
		XCTAssertEqual(script.calls, [Control.owner, Control.pair])
		XCTAssertTrue(script.said.contains("agents.example.com"), "still said")
	}

	func testYesCountsBeforeTheServerAlone() {
		let script = PairByLine.typed(["--yes", "https://agents.example.com", "K7PD-W3QX", "studio"])
		XCTAssertEqual(script?.yes, true)
		XCTAssertEqual(script?.params.server, "https://agents.example.com")
		XCTAssertEqual(script?.params.name, "studio")
		let named = PairByLine.typed(["https://agents.example.com", "K7PD-W3QX", "--yes"])
		XCTAssertEqual(named?.yes, false, "a name is no answer")
		XCTAssertEqual(named?.params.name, "--yes")
		XCTAssertNil(PairByLine.typed(["--yes", "https://agents.example.com"])?.params)
	}

	func testYesOnTheLineIsNoAnswerAtAgentRunsOwn() {
		let ours = PairOwner(server: "https://api.agentrun.ai", owner: "own_1", account: "ada@example.com", place: "Personal")
		XCTAssertEqual(line(ours, yes: true, types: nil).calls, [Control.owner])
		XCTAssertEqual(line(ours, yes: true, types: "n").calls, [Control.owner])
		let yes = line(ours, types: "y")
		XCTAssertEqual(yes.calls, [Control.owner, Control.pair])
		XCTAssertEqual(yes.owner, "own_1")
	}

	func testLettersThatLookLikeOursAreShownAsTheyGoOverTheLine() throws {
		// The first letter is Cyrillic.
		let like = PairOwner(server: "https://\u{0430}pi.agentrun.ai", owner: "own_1", account: "ada@example.com", place: "Personal, on AgentRun")
		let warning = try XCTUnwrap(like.warning)
		XCTAssertTrue(warning.hasPrefix("This is not AgentRun's own server: xn--"), warning)
		XCTAssertFalse(like.question.contains("\u{0430}"))
		XCTAssertTrue(like.question.hasSuffix(".\nWorkspace: Personal, on AgentRun"), "the workspace's name stands alone")
		let kept = AttachSettings(server: like.server, computer: "c1", account: "ada@example.com", place: "Personal")
		XCTAssertFalse(kept.worksFor.contains("\u{0430}"))
	}

	func testTheControlCallsAreNeverADriverMethod() {
		let driver = Driver(platform: FakeOS().platform(), policy: Policy(), caller: .attached, machine: MachineInfo(os: "macos", osVersion: nil, device: nil))
		let methods = driver.router().methods
		XCTAssertFalse(methods.contains(Control.pair), "attach serves the driver's router: pairing is the socket's only")
		XCTAssertFalse(methods.contains(Control.unpair))
		XCTAssertFalse(methods.contains(Control.owner))
		XCTAssertFalse(methods.contains { $0.hasPrefix("computerd.") })
	}

	func testALocalCallAnswersTheResultOrTheErrorOfItsKind() async throws {
		let path = dir + "/s.sock"
		let listener = try UnixSocket.listen(path)
		defer { close(listener) }
		var router = Router()
		router.on(Control.pair, PairParams.self) { p in
			if p.code == "bad" { throw RPCError.denied("refused the code") }
			return AttachSettings(server: p.server, computer: "cmp_1")
		}
		let served = router
		let thread = Thread {
			while let fd = UnixSocket.accept(listener) {
				Task {
					await Connection(router: served, output: FDOutput(fd: fd)).serve(FDLines.read(fd: fd))
					close(fd)
				}
			}
		}
		thread.start()
		let ok = try await Task.detached { try LocalCall.call(Control.pair, try Coders.json(PairParams(server: "https://a.example", code: "K7PD-W3QX")), path: path) }.value
		XCTAssertEqual(ok["computer"], .string("cmp_1"))
		do {
			_ = try await Task.detached { try LocalCall.call(Control.pair, try Coders.json(PairParams(server: "https://a.example", code: "bad")), path: path) }.value
			XCTFail("it did not throw")
		} catch let e as RPCError {
			XCTAssertEqual(e.kind, .denied)
			XCTAssertEqual(e.message, "refused the code")
		}
	}
}

final class Box: @unchecked Sendable {
	private let lock = NSLock()
	private var stored: String?
	var value: String? { lock.withLock { stored } }
	func set(_ v: String) { lock.withLock { stored = v } }
}
