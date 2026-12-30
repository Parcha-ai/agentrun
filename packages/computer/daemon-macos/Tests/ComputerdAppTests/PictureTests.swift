#if os(macOS)
import AppKit
@testable import ComputerdApp
import ComputerdKit
import ComputerdMac
import XCTest

final class PictureTests: XCTestCase {
	@MainActor func testPictures() async throws {
		let out = "/tmp/computerd-pictures"
		try FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
		_ = NSApplication.shared
		let ada = AttachSettings(server: "https://api.agentrun.ai", computer: "c", account: "ada@example.com", place: "Personal")
		let mine = AttachSettings(server: "https://agents.example.com", computer: "c")
		let panes = Permissions.panes.map(\.name)
		typealias Now = Onboarding.Now
		let fresh = Now(missing: panes, answered: false, mayAsk: false, starts: true, settings: nil, status: nil, stopped: false)
		let ready = Now(missing: [], answered: true, mayAsk: true, starts: true, settings: nil, status: nil, stopped: false)
		func added(_ settings: AttachSettings, _ status: String?, stopped: Bool = false) -> Now { Now(missing: [], answered: true, mayAsk: true, starts: true, settings: settings, status: status, stopped: stopped) }
		let ours = PairOwner(server: "https://api.agentrun.ai", owner: "m", account: "ada@example.com", place: "Personal")
		let theirs = PairOwner(server: "https://agents.example.com")
		let shots: [(String, Now, PairOwner?, String?)] = [
			("1-first", fresh, nil, nil),
			("2-one-missing", Now(missing: [panes[1]], answered: false, mayAsk: false, starts: false, settings: nil, status: nil, stopped: false), nil, nil),
			("3-code", ready, nil, nil),
			("4-wrong-code", ready, nil, "Not added. This code is wrong, used, or has run out. Make a new one."),
			("5-whose", ready, ours, nil),
			("6-whose-not-ours", ready, theirs, nil),
			("6b-whose-not-ours-named", ready, PairOwner(server: "https://agents.example.com", owner: "m", account: "ada@example.com", place: "Personal"), nil),
			("7-connected", added(ada, "Connected"), nil, nil),
			("8-offline", added(ada, "Not connected. Trying again…"), nil, nil),
			("9-stopped", added(ada, "Stopped by you: AgentRun can't use this Mac", stopped: true), nil, nil),
			("10-removed", added(ada, Attach.stop(4401)), nil, nil),
			("11-nobody-named", added(mine, "Connected"), nil, nil),
		]
		func keep(_ window: NSWindow, _ name: String) async throws {
			window.orderFrontRegardless()
			window.layoutIfNeeded()
			try await Task.sleep(nanoseconds: 250_000_000)
			let view = try XCTUnwrap(window.contentView?.superview)
			let picture = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
			view.cacheDisplay(in: view.bounds, to: picture)
			try XCTUnwrap(picture.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: "\(out)/\(name).png"))
			window.close()
		}
		for dark in [false, true] {
			let look = NSAppearance(named: dark ? .darkAqua : .aqua), theme = dark ? "dark" : "light"
			for (name, now, whose, note) in shots {
				let app = AppDelegate()
				let one = Onboarding(app: app)
				one.window.appearance = look
				one.codeField.stringValue = name == "10-removed" ? "" : "K7PD-W3QX"
				one.waiting = note
				if let whose { one.ask(whose, PairParams(server: whose.server, code: "K7PD-W3QX", owner: whose.owner)) }
				one.show(now); one.window.makeFirstResponder(one.codeField)
				try await keep(one.window, "\(name)-\(theme)")
			}
			let grants = GrantsWindow(panes: Permissions.panes, onDone: {}, onClose: {})
			grants.window.appearance = look
			grants.render()
			try await keep(grants.window, "12-lists-\(theme)")
		}
	}
}
#endif
