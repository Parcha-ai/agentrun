import Foundation

/// The attach binding (spec/computer/attach.md): the driver dials wss://<server>/v2/computers/attach with its token in
/// the upgrade's Authorization header and the subprotocol of the version it speaks, and answers the server's JSON-RPC
/// messages, one per text frame. The server is the caller.
public enum Attach {
	public static let path = "/v2/computers/attach"
	public static let pairPath = "/v2/computers/pair"
	/// A computer that belongs to one person: first whose a code is, then the pairing with that owner.
	public static let ownerPath = "/v2/owned-computers/pairings/owner"
	public static let ownedPairPath = "/v2/owned-computers/pair"
	/// AgentRun's own server. Any other is named as not AgentRun's before this Mac is added there.
	public static let ownHost = "api.agentrun.ai"
	public static var subprotocol: String { "agentrun.computer.\(protocolVersion)" }
	/// Each side pings this often, so a NAT keeps the path open.
	public static let heartbeatMs = 20_000
	/// Nothing heard for this long (not a message, not a pong) closes the socket with Close.idle.
	public static let idleMs = 60_000
	/// The longest a driver waits between two dials.
	public static let redialMaxMs = 60_000
	/// A socket up this long resets the redial count.
	public static let steadyMs = 60_000
	/// A pairing code: eight characters with no 0, O, 1 or I, "K7PD-W3QX".
	public static let codeAlphabet = Set("ABCDEFGHJKLMNPQRSTUVWXYZ23456789")

	/// The close codes the driver sends or stops on (the server's full list is src/attach.ts ATTACH_CLOSE).
	public enum Close {
		/// The computer's hello is not what it paired as: pair again.
		public static let mismatch = 4400
		/// The token is unknown or was revoked: pair again.
		public static let unauthorized = 4401
		public static let idle = 4408
		/// Sent by the driver: the person at this Mac pressed Stop. The server ends the run that holds it.
		public static let stopped = 4410
		/// Sent by the server: it moves the line between itself and the runner of a run, and takes the next dial at once.
		public static let moved = 4411
		/// The driver speaks another protocol version: update it.
		public static let `protocol` = 4426
	}

	/// The end of each status after which this Mac has to be added anew.
	public static let addAgain = "Add it again."

	/// What a person reads after a close with this code, or nil when the driver dials again.
	public static func stop(_ code: Int) -> String? {
		switch code {
		case Close.mismatch: return "This isn't the Mac that was added. \(addAgain)"
		case Close.unauthorized: return "This Mac isn't added any more. \(addAgain)"
		case Close.protocol: return "This program and the server don't fit together any more. Update this program."
		default: return nil
		}
	}

	/// How long to wait before redial number attempt (from 0): 1 s doubling to redialMaxMs, less up to a fifth at
	/// random so a fleet that lost the server together does not come back together.
	public static func redialDelayMs(_ attempt: Int, random: Double = Double.random(in: 0..<1)) -> Int {
		let doubled = 1000 * Double(1 << max(0, min(attempt, 16)))
		let base = min(Double(redialMaxMs), doubled)
		return Int((base * (1 - random / 5)).rounded())
	}

	/// How long to wait after each end of the socket, by attach.md's rule: redialDelayMs, its count from 0 again after a
	/// socket that stood steadyMs. A move the server announced (Close.moved) waits the first delay and leaves the count
	/// as it was. After movesAMinute of those within a minute, a move waits like any other close, until a socket has
	/// stood steadyMs.
	public struct RedialWait: Sendable {
		public static let movesAMinute = 10
		private var attempt = 0
		private var moves: [Double] = []
		private var bounded = false

		public init() {}

		/// The person's own press counts the waits from the first one again.
		public mutating func restart() { attempt = 0 }

		/// stoodMs: how long the socket was open, 0 for a dial that opened none. moved: the server announced this end and
		/// the next dial comes at once.
		public mutating func after(_ code: Int, stoodMs: Double, nowMs: Double, random: Double = Double.random(in: 0..<1)) -> (delayMs: Int, moved: Bool) {
			if stoodMs >= Double(steadyMs) { (attempt, bounded) = (0, false) }
			if code == Close.moved, !bounded {
				moves.removeAll { nowMs - $0 >= 60_000 }
				if moves.count < Self.movesAMinute {
					moves.append(nowMs)
					return (redialDelayMs(0, random: random), true)
				}
				bounded = true
			}
			defer { attempt = min(attempt + 1, 16) }
			return (redialDelayMs(attempt, random: random), false)
		}
	}

	/// A code as a person typed it, made canonical: upper case, the dash put in. Nil when it is not a pairing code.
	public static func pairingCode(_ typed: String) -> String? {
		let letters = typed.uppercased().filter { $0 != "-" && $0 != " " }
		guard letters.count == 8, letters.allSatisfy(codeAlphabet.contains) else { return nil }
		return "\(letters.prefix(4))-\(letters.suffix(4))"
	}
}

/// What a driver sends to trade a pairing code for its computer's token: POST /v2/computers/pair.
public struct PairRequest: Sendable, Codable, Equatable {
	public var code: String
	/// What the person calls the machine.
	public var name: String
	/// The driver's hello, so the server knows what it pairs.
	public var hello: HelloResult
	/// Whom the person said yes to, as the server named them (PairOwner.owner).
	public var owner: String?

	public init(code: String, name: String, hello: HelloResult, owner: String? = nil) {
		self.code = code
		self.name = name
		self.hello = hello
		self.owner = owner
	}
}

/// The server's answer: the computer's id, and its token, which the driver keeps in the keychain.
public struct PairResult: Sendable, Codable, Equatable {
	public var computer: String
	public var token: String
	public var account: String?
	public var place: String?

	public init(computer: String, token: String, account: String? = nil, place: String? = nil) {
		self.computer = computer
		self.token = token
		self.account = account
		self.place = place
	}
}

/// Whose computer a code would make this Mac, for the person to read before they say yes.
public struct PairOwner: Sendable, Codable, Equatable {
	public var server: String
	/// Nil: the server does not say whose it becomes.
	public var owner: String?
	public var account: String?
	public var place: String?

	public init(server: String, owner: String? = nil, account: String? = nil, place: String? = nil) {
		self.server = server
		self.owner = owner
		self.account = account
		self.place = place
	}

	/// As it goes over the line (xn--…): letters of another alphabet can look like AgentRun's own address.
	var host: String {
		guard let parts = URLComponents(string: server), let host = parts.encodedHost else { return server }
		return parts.port.map { "\(host):\($0)" } ?? host
	}

	/// Said first, and nil only at AgentRun's own server: a stranger may have sent the address with the code.
	public var warning: String? {
		AttachSettings.isOwn(server) ? nil : "This is not AgentRun's own server: \(host)"
	}

	public var question: String {
		guard owner != nil, let account, let place else { return "\(host) does not say whose computer this becomes. Whoever runs it can use this Mac." }
		// The workspace last and on a line of its own: its name can't read on as part of our sentence.
		return "This computer will work for \(account), on \(AttachSettings.isOwn(server) ? "AgentRun" : host).\nWorkspace: \(place)"
	}

	public static let hint = "Only use a code you made yourself."

	/// A server's words on one line, with nothing in them that turns or hides letters.
	static func line(_ text: String) -> String {
		let kept = text.unicodeScalars.filter { ![.control, .format, .lineSeparator, .paragraphSeparator, .surrogate, .privateUse, .unassigned].contains($0.properties.generalCategory) }
		let line = String(String.UnicodeScalarView(kept)).trimmingCharacters(in: .whitespaces)
		return line.count > 100 ? line.prefix(99) + "…" : line
	}
}

/// Which server this Mac is paired with, kept in Paths.attach. The token is not here: it is in the keychain.
public struct AttachSettings: Sendable, Codable, Equatable {
	/// The LaunchAgent's label: `launchctl kickstart -k gui/<uid>/<label>` restarts the app.
	public static let agentLabel = "ai.parcha.computerd"

	/// The server's base URL: https://agentrun.example.
	public var server: String
	/// The id the server gave this computer when it paired.
	public var computer: String
	/// The person at this Mac pressed Stop. It holds after a restart too, until they allow agents again.
	public var stopped: Bool?
	/// A Stop the server has not been told of yet.
	public var untold: Bool?
	/// Whom this Mac works for, as the server named them: shown while it is paired.
	public var account: String?
	public var place: String?

	public init(server: String, computer: String, stopped: Bool? = nil, untold: Bool? = nil, account: String? = nil, place: String? = nil) {
		self.account = account
		self.place = place
		self.server = server
		self.computer = computer
		self.stopped = stopped
		self.untold = untold
	}

	/// A server's base URL, checked: http or https, a host, no query. Plain http only for this machine itself.
	public static func base(_ text: String) throws -> URL {
		guard var parts = URLComponents(string: text), let scheme = parts.scheme?.lowercased(), let host = parts.host, !host.isEmpty else {
			throw RPCError.invalid("\(text.isEmpty ? "This" : text) isn't an address. One looks like https://\(Attach.ownHost).")
		}
		guard scheme == "https" || (scheme == "http" && ["localhost", "127.0.0.1", "::1"].contains(host)) else {
			throw RPCError.invalid("The address has to begin with https://.")
		}
		guard parts.query == nil, parts.fragment == nil else { throw RPCError.invalid("The address can't hold a ? or a #.") }
		while parts.path.hasSuffix("/") { parts.path.removeLast() }
		guard let url = parts.url else { throw RPCError.invalid("\(text) isn't an address.") }
		return url
	}

	/// Where the computer dials: the server's attach path, over wss (ws for a server on this machine).
	public func attachURL() throws -> URL {
		var parts = URLComponents(url: try Self.base(server), resolvingAgainstBaseURL: false)!
		parts.scheme = parts.scheme == "https" ? "wss" : "ws"
		parts.path += Attach.path
		return parts.url!
	}

	public static func pairURL(_ server: String, _ path: String = Attach.pairPath) throws -> URL {
		try base(server).appendingPathComponent(String(path.dropFirst()))
	}

	public static func isOwn(_ server: String) -> Bool {
		guard let parts = URLComponents(string: server) else { return false }
		return parts.scheme?.lowercased() == "https" && parts.encodedHost?.lowercased() == Attach.ownHost && [nil, 443].contains(parts.port) && parts.user == nil && parts.password == nil
	}

	/// What the server is called here: its address, where it is not AgentRun's own.
	public var at: String { Self.isOwn(server) ? "AgentRun" : PairOwner(server: server).host }

	/// "ada@example.com, on AgentRun", with the workspace on a line of its own, or the server alone where nobody is named.
	public var worksFor: String {
		guard let account, let place else { return at }
		return "\(account), on \(at)\nWorkspace: \(place)"
	}

	public static func load(_ path: String = Paths.attach) -> AttachSettings? {
		guard let data = FileManager.default.contents(atPath: path) else { return nil }
		return try? JSONDecoder().decode(AttachSettings.self, from: data)
	}

	public func save(_ path: String = Paths.attach) throws {
		let dir = (path as NSString).deletingLastPathComponent
		try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
		let data = try Coders.encode(self)
		guard FileManager.default.createFile(atPath: path, contents: data, attributes: [.posixPermissions: 0o600]) else {
			throw RPCError.denied("cannot write \(path)")
		}
	}
}

/// The person's Stop. What counts is held here, not in the file: an agent with a shell can delete or break the file, and
/// the Stop works all the same. The file only carries it over a restart.
public struct PersonStop: Sendable {
	public private(set) var settings: AttachSettings?
	public private(set) var stopped = false
	/// The server is still to be told, also when the person has allowed agents again meanwhile: until then it holds
	/// that the run goes on.
	public private(set) var untold = false
	/// Whether the file says the same.
	public private(set) var kept = true
	let path: String

	public init(path: String = Paths.attach) {
		self.path = path
		read()
	}

	/// At the start, and after this Mac was paired or unpaired. A new pairing begins with no Stop; for the same computer the
	/// one held here stays, whatever the file says: what an agent left running can write there.
	public mutating func read() {
		let before = settings?.computer
		settings = AttachSettings.load(path)
		if let before, before == settings?.computer { return keep() }
		stopped = settings?.stopped == true
		untold = settings?.untold == true
		kept = true
	}

	public mutating func press() {
		stopped = true
		untold = true
	}

	public mutating func allow() {
		stopped = false
	}

	public mutating func told() {
		untold = false
		keep()
	}

	/// Writes it down. Called after the line is closed, never before.
	public mutating func keep() {
		guard var now = settings else { return }
		now.stopped = stopped ? true : nil
		now.untold = untold ? true : nil
		settings = now
		kept = (try? now.save(path)) != nil
	}

	/// What the menu says while it holds.
	public var words: String? {
		guard stopped else { return nil }
		return kept ? "Stopped by you: \(settings?.at ?? "AgentRun") can't use this Mac" : "Stopped until this program starts again"
	}
}

extension Policy {
	/// The policy file, or the default (any app, and nothing granted to the paired server) when there is none.
	public static func load(_ path: String = Paths.policy) throws -> Policy {
		guard let data = FileManager.default.contents(atPath: path) else { return Policy() }
		do {
			return try JSONDecoder().decode(Policy.self, from: data)
		} catch {
			throw RPCError.invalid("\(path) is not a policy: \(error)")
		}
	}
}
