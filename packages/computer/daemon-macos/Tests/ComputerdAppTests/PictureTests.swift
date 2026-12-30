#if os(macOS)
import AppKit
@testable import ComputerdApp
import ComputerdKit
import XCTest

final class PictureTests: XCTestCase {
	@MainActor func testPictures() async throws {
		let out = "/tmp/computerd-pictures"
		try FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
		_ = NSApplication.shared
		let ours = PairOwner(server: "https://api.agentrun.ai", owner: "m", account: "ada@example.com", place: "Personal")
		let theirs = PairOwner(server: "https://agents.example.com", owner: "m", account: "ada@example.com", place: "Personal")
		let silent = PairOwner(server: "https://agents.example.com")
		for dark in [false, true] {
			for (name, whose, said) in [("1-code", nil, nil), ("2-ours", ours, nil), ("3-not-ours", theirs, nil), ("4-says-not-whose", silent, nil),
				("5-added", nil, "This Mac works for ada@example.com, on AgentRun\nWorkspace: Personal\nConnected"),
				("6-stopped", nil, "This Mac works for ada@example.com, on AgentRun\nWorkspace: Personal\nStopped by you: AgentRun can't use this Mac")] as [(String, PairOwner?, String?)] {
				let app = AppDelegate()
				let window = Onboarding(app: app)
				window.window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
				window.serverField.stringValue = "https://api.agentrun.ai"
				window.codeField.stringValue = "K7PD-W3QX"
				window.refresh()
				if let said {
					window.added = true
					window.pairState.stringValue = said
					window.draw()
				}
				if let whose { window.show(whose, PairParams(server: whose.server, code: "K7PD-W3QX")) }
				window.window.orderFrontRegardless()
				window.window.layoutIfNeeded()
				try await Task.sleep(nanoseconds: 300_000_000)
				let view = try XCTUnwrap(window.window.contentView?.superview)
				let picture = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
				view.cacheDisplay(in: view.bounds, to: picture)
				try XCTUnwrap(picture.representation(using: .png, properties: [:])).write(to: URL(fileURLWithPath: "\(out)/\(name)-\(dark ? "dark" : "light").png"))
				window.window.close()
			}
		}
	}
}
#endif
