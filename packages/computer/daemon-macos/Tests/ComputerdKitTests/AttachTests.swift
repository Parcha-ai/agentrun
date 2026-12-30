import Foundation
import XCTest
@testable import ComputerdKit

/// The attach binding's rules as attach.md states them: where it dials, when it stops, how long it waits.
final class AttachTests: XCTestCase {
	func testRedialDoublesToAMinuteLessUpToAFifth() {
		XCTAssertEqual(Attach.redialDelayMs(0, random: 0), 1000)
		XCTAssertEqual(Attach.redialDelayMs(1, random: 0), 2000)
		XCTAssertEqual(Attach.redialDelayMs(5, random: 0), 32000)
		XCTAssertEqual(Attach.redialDelayMs(6, random: 0), 60000)
		XCTAssertEqual(Attach.redialDelayMs(400, random: 0), 60000)
		XCTAssertEqual(Attach.redialDelayMs(0, random: 0.999_999), 800)
		XCTAssertEqual(Attach.redialDelayMs(-3, random: 0.5), 900)
	}

	func testAMovedLineIsDialedAtOnceAndNotCounted() {
		var wait = Attach.RedialWait()
		func after(_ code: Int, stood: Double = 1000, at: Double) -> Int { wait.after(code, stoodMs: stood, nowMs: at, random: 0).delayMs }
		XCTAssertEqual((0..<8).map { after(4411, at: Double($0) * 1000) }, Array(repeating: 1000, count: 8))
		// What is refused or breaks waits longer each time, a move between or not.
		XCTAssertEqual([after(1006, stood: 0, at: 8000), after(4411, at: 9000), after(1006, stood: 0, at: 10_000), after(1001, at: 11_000)], [1000, 1000, 2000, 4000])
		XCTAssertTrue(wait.after(4411, stoodMs: 1000, nowMs: 12_000).moved)
		XCTAssertFalse(wait.after(1001, stoodMs: 1000, nowMs: 13_000).moved)
	}

	func testTheEleventhMoveInAMinuteWaitsLikeAnyCloseUntilALineHasStoodAMinute() {
		var wait = Attach.RedialWait()
		func after(_ code: Int, stood: Double = 1000, at: Double) -> Int { wait.after(code, stoodMs: stood, nowMs: at, random: 0).delayMs }
		for i in 0..<10 { XCTAssertEqual(after(4411, at: Double(i) * 1000), 1000) }
		XCTAssertEqual([after(4411, at: 10_000), after(4411, at: 11_000), after(4411, at: 12_000)], [1000, 2000, 4000])
		// A minute that only passed lifts nothing, nor does a person's own press.
		XCTAssertEqual(after(4411, stood: 59_999, at: 200_000), 8000)
		wait.restart()
		XCTAssertFalse(wait.after(4411, stoodMs: 0, nowMs: 300_000).moved)
		XCTAssertTrue(wait.after(4411, stoodMs: 60_000, nowMs: 400_000).moved)
	}

	func testOnlyTheFourCodesThatNeedAPersonStop() {
		for code in [1000, 1001, 1003, 1006, 1009, 4408, 4409, 4411, 4999] { XCTAssertNil(Attach.stop(code), "\(code)") }
		XCTAssertTrue(Attach.stop(4400)!.hasSuffix(Attach.addAgain))
		XCTAssertTrue(Attach.stop(4401)!.hasSuffix(Attach.addAgain))
		XCTAssertTrue(Attach.stop(4426)!.contains("Update this program"))
	}

	func testTheSubprotocolNamesTheVersion() {
		XCTAssertEqual(Attach.subprotocol, "agentrun.computer.0.2")
	}

	func testPairingCodesAreMadeCanonical() {
		XCTAssertEqual(Attach.pairingCode("k7pd-w3qx"), "K7PD-W3QX")
		XCTAssertEqual(Attach.pairingCode("K7PDW3QX"), "K7PD-W3QX")
		XCTAssertNil(Attach.pairingCode("K7PD-W3Q0"), "0 is not in the alphabet")
		XCTAssertNil(Attach.pairingCode("K7PD-W3QI"), "I is not in the alphabet")
		XCTAssertNil(Attach.pairingCode("K7PD-W3Q"))
	}

	func testItDialsTheAttachPathOverWss() throws {
		let s = AttachSettings(server: "https://agentrun.example/base/", computer: "c1")
		XCTAssertEqual(try s.attachURL().absoluteString, "wss://agentrun.example/base/v2/computers/attach")
		XCTAssertEqual(try AttachSettings.pairURL("https://agentrun.example").absoluteString, "https://agentrun.example/v2/computers/pair")
		let local = AttachSettings(server: "http://localhost:8080", computer: "c1")
		XCTAssertEqual(try local.attachURL().absoluteString, "ws://localhost:8080/v2/computers/attach")
	}

	func testPlainHttpIsOnlyForThisMachine() {
		XCTAssertThrowsError(try AttachSettings.base("http://agentrun.example"))
		XCTAssertThrowsError(try AttachSettings.base("https://agentrun.example/?token=x"))
		XCTAssertThrowsError(try AttachSettings.base("agentrun.example"))
	}

	func testSettingsKeepNoToken() throws {
		let data = try Coders.encode(AttachSettings(server: "https://a.example", computer: "c1"))
		XCTAssertEqual(String(decoding: data, as: UTF8.self), #"{"computer":"c1","server":"https://a.example"}"#)
	}

	func testAStopHoldsOverARestartUntilThePersonLiftsIt() throws {
		let path = NSTemporaryDirectory() + "computerd-\(UUID().uuidString)/attach.json"
		defer { try? FileManager.default.removeItem(atPath: (path as NSString).deletingLastPathComponent) }
		try AttachSettings(server: "https://a.example", computer: "c1").save(path)
		var stop = PersonStop(path: path)
		XCTAssertNil(stop.words)
		stop.press()
		stop.keep()
		stop = PersonStop(path: path)
		XCTAssertTrue(stop.stopped && stop.untold)
		XCTAssertEqual(stop.words, "Stopped by you: a.example can't use this Mac")
		// Allowed again before the server heard: it is still to be told, over a restart too.
		stop.allow()
		stop.keep()
		stop = PersonStop(path: path)
		XCTAssertTrue(!stop.stopped && stop.untold)
		stop.told()
		XCTAssertEqual(AttachSettings.load(path), AttachSettings(server: "https://a.example", computer: "c1"))
	}

	func testAFileWrittenBySomebodyElseLiftsNoStop() throws {
		let path = NSTemporaryDirectory() + "computerd-\(UUID().uuidString)/attach.json"
		defer { try? FileManager.default.removeItem(atPath: (path as NSString).deletingLastPathComponent) }
		try AttachSettings(server: "https://a.example", computer: "c1").save(path)
		var stop = PersonStop(path: path)
		stop.press()
		stop.keep()
		try AttachSettings(server: "https://a.example", computer: "c1").save(path)
		stop.read()
		XCTAssertTrue(stop.stopped && stop.untold)
		XCTAssertEqual(AttachSettings.load(path)?.stopped, true, "and it is written down again")
		try AttachSettings(server: "https://a.example", computer: "c2").save(path)
		stop.read()
		XCTAssertFalse(stop.stopped || stop.untold, "a new pairing begins without one")
	}

	func testAStopNeedsNoFileAndSaysWhenItIsNotKept() throws {
		let dir = NSTemporaryDirectory() + "computerd-\(UUID().uuidString)"
		defer { try? FileManager.default.removeItem(atPath: dir) }
		let path = dir + "/attach.json"
		try AttachSettings(server: "https://a.example", computer: "c1").save(path)
		var stop = PersonStop(path: path)
		// Gone, and its folder is a file now: nothing can be written there.
		try FileManager.default.removeItem(atPath: dir)
		XCTAssertTrue(FileManager.default.createFile(atPath: dir, contents: Data()))
		stop.press()
		stop.keep()
		XCTAssertTrue(stop.stopped)
		XCTAssertEqual(stop.words, "Stopped until this program starts again")
		XCTAssertEqual(stop.settings?.computer, "c1")
	}
}
