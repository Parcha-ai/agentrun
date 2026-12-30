import Foundation
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

/// The local control calls: methods the app serves on its own unix socket only, never over attach. The command line
/// and the window hand the app work that needs its login session: pairing, whose token goes into the user's keychain,
/// which a process started over SSH cannot write ("User interaction is not allowed").
public enum Control {
	/// computerd.pair {server, code, name?} -> the AttachSettings kept. The app then dials the server.
	public static let pair = "computerd.pair"
	/// computerd.owner {server, code} -> PairOwner: whose computer the code would make this Mac. Nothing is paired.
	public static let owner = "computerd.owner"
	/// computerd.unpair {} -> {}: the token and the server forgotten, the socket to it closed.
	public static let unpair = "computerd.unpair"
}

/// computerd.pair's params: the server's URL, the code its console shows, and what to call this Mac there.
public struct PairParams: Sendable, Codable, Equatable {
	public var server: String
	public var code: String
	public var name: String?
	/// Whom the person said yes to (PairOwner.owner). Without it the server is one that keeps no person's computers.
	public var owner: String?

	public init(server: String, code: String, name: String? = nil, owner: String? = nil) {
		self.server = server
		self.code = code
		self.name = name
		self.owner = owner
	}
}

/// Trades the code a server's console shows for this computer's id and token (POST /v2/computers/pair), keeps the
/// token and the server. Runs in the app that serves the socket, which owns the keychain; post and keep are the
/// platform's.
public struct Pairer: Sendable {
	/// POSTs a JSON body; answers the HTTP status and body.
	public var post: @Sendable (URL, Data) async throws -> (status: Int, body: Data)
	/// Keeps the token for the computer id.
	public var keep: @Sendable (_ token: String, _ computer: String) throws -> Void
	/// Where the settings go: Paths.attach.
	public var settingsPath: String

	public init(post: @escaping @Sendable (URL, Data) async throws -> (status: Int, body: Data), keep: @escaping @Sendable (String, String) throws -> Void, settingsPath: String = Paths.attach) {
		self.post = post
		self.keep = keep
		self.settingsPath = settingsPath
	}

	private static func code(_ typed: String) throws -> String {
		guard let code = Attach.pairingCode(typed) else {
			throw RPCError.invalid("\(typed.isEmpty ? "This" : typed) isn't a code. One has eight letters and digits, like K7PD-W3QX.")
		}
		return code
	}

	/// How a server answers a code it doesn't know: 501 is one that keeps no person's computers, and says no more than that.
	private static let unknown: Set<Int> = [401, 404, 501]
	private static var wrongCode: RPCError { .denied("This code is wrong, used, or has run out. Make a new one.") }

	/// Whose the code is. A server that keeps no person's computers answers as for a wrong code (401), so there nobody is
	/// named and the person decides about the server. AgentRun's own always names one: there it is a wrong code.
	public func owner(_ p: PairParams) async throws -> PairOwner {
		let code = try Self.code(p.code)
		let base = try AttachSettings.base(p.server)
		let (status, data) = try await post(try AttachSettings.pairURL(p.server, Attach.ownerPath), try Coders.encode(["code": code]))
		if status == 200 {
			struct Answer: Decodable { var owner: String, account: String, place: String }
			guard let said = try? JSONDecoder().decode(Answer.self, from: data) else {
				throw RPCError.invalid("\(base.absoluteString) doesn't say whose the code is.")
			}
			return PairOwner(server: base.absoluteString, owner: said.owner, account: PairOwner.line(said.account), place: PairOwner.line(said.place))
		}
		guard Self.unknown.contains(status) else { throw RPCError.denied("\(base.absoluteString) didn't say whose the code is (\(status)): \(Self.words(data))") }
		guard !AttachSettings.isOwn(base.absoluteString) else { throw Self.wrongCode }
		return PairOwner(server: base.absoluteString)
	}

	/// name: what to call this Mac when the params name nothing. Once the server answered 200 or 201 it has spent the
	/// code and recorded the computer: a token that cannot be kept then is said so, with what the person does next.
	public func pair(_ p: PairParams, name defaultName: String, hello: HelloResult) async throws -> AttachSettings {
		let code = try Self.code(p.code)
		let base = try AttachSettings.base(p.server)
		guard p.owner != nil || !AttachSettings.isOwn(base.absoluteString) else { throw RPCError.denied("Nobody was asked whose computer this becomes.") }
		let name = p.name ?? defaultName
		let path = p.owner == nil ? Attach.pairPath : Attach.ownedPairPath
		let (status, data) = try await post(try AttachSettings.pairURL(p.server, path), try Coders.encode(PairRequest(code: code, name: name, hello: hello, owner: p.owner)))
		guard status == 200 || status == 201 else {
			// A person's code: it was good when they were asked, and is not any more.
			if p.owner != nil && Self.unknown.contains(status) { throw Self.wrongCode }
			throw RPCError.denied("\(base.absoluteString) refused the code (\(status)): \(Self.words(data))")
		}
		let result: PairResult
		do {
			result = try JSONDecoder().decode(PairResult.self, from: data)
		} catch {
			throw RPCError.invalid("\(base.absoluteString) gave an answer this program can't read: \(error)")
		}
		let settings = AttachSettings(server: base.absoluteString, computer: result.computer, account: result.account.map(PairOwner.line), place: result.place.map(PairOwner.line))
		do {
			try keep(result.token, result.computer)
			try settings.save(settingsPath)
		} catch {
			let why = (error as? RPCError)?.message ?? "\(error)"
			throw RPCError.denied("\(base.absoluteString) added this Mac as \(name), but its key couldn't be kept here (\(why)). In the console open Settings, then Computers, remove \(name), and add it again.")
		}
		return settings
	}

	/// A server's error body in words: its message when it is JSON with one, else its first 300 characters.
	public static func words(_ data: Data) -> String {
		if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
			if let message = object["message"] as? String { return message }
			if let error = object["error"] as? [String: Any], let message = error["message"] as? String { return message }
			if let error = object["error"] as? String { return error }
		}
		return String(String(decoding: data, as: UTF8.self).prefix(300))
	}
}

/// `computerd pair`: the window's two steps in a terminal. The line may have been sent to somebody to paste, so a server
/// that isn't AgentRun's own is named and asked about too, also where it says nobody's name.
public enum PairByLine {
	/// What follows `pair`: [--yes] SERVER CODE [NAME]. `--yes` counts before the server alone: behind it, it is a name.
	public static func typed(_ words: [String]) -> (params: PairParams, yes: Bool)? {
		let yes = words.first == "--yes"
		let given = Array(words.dropFirst(yes ? 1 : 0))
		guard given.count == 2 || given.count == 3 else { return nil }
		return (PairParams(server: given[0], code: given[1], name: given.count == 3 ? given[2] : nil), yes)
	}

	/// yes: `--yes`, for who sets up a server of their own by script; at AgentRun's own a person is asked all the same.
	/// read: the answer typed, nil without a terminal. call: a control call on the app's socket.
	public static func run(_ typed: PairParams, yes: Bool, read: (() -> String?)?, say: (String) -> Void, call: (String, PairParams) throws -> JSON) throws -> JSON {
		var params = typed
		let whose = try Coders.decoder().decode(PairOwner.self, from: Coders.encode(try call(Control.owner, params)))
		say([whose.warning, whose.question, PairOwner.hint].compactMap(\.self).joined(separator: "\n"))
		if !yes || whose.warning == nil {
			guard let read else { throw RPCError.denied("not added: nobody can answer here\(whose.warning == nil ? "" : ", and --yes was not given")") }
			say("Add this Mac? [y/N]")
			guard ["y", "yes"].contains((read() ?? "").trimmingCharacters(in: .whitespaces).lowercased()) else { throw RPCError.denied("not added") }
		}
		params.owner = whose.owner
		return try call(Control.pair, params)
	}
}

/// One JSON-RPC call on the app's socket, for the command line and the window: its result, or the app's error as an
/// RPCError of the same kind.
public enum LocalCall {
	public static func call(_ method: String, _ params: JSON? = nil, path: String = Paths.socket) throws -> JSON {
		let fd = try UnixSocket.connect(path)
		defer { sysClose(fd) }
		var request: [String: JSON] = ["jsonrpc": .string("2.0"), "id": .int(1), "method": .string(method)]
		if let params { request["params"] = params }
		guard FDOutput.writeAll(fd, try Coders.encode(JSON.object(request)) + Data([10])) else {
			throw RPCError.invalid("Computerd closed its socket before \(method) was sent")
		}
		var reply = Data()
		var buffer = [UInt8](repeating: 0, count: 64 * 1024)
		while !reply.contains(10) {
			let n = buffer.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
			if n < 0 && errno == EINTR { continue }
			if n <= 0 { break }
			reply.append(contentsOf: buffer[0..<n])
		}
		struct Reply: Decodable {
			struct Failure: Decodable {
				struct Kind: Decodable { var kind: ErrorKind? }
				var message: String
				var data: Kind?
			}
			var result: JSON?
			var error: Failure?
		}
		let line = reply.split(separator: 10).first.map { Data($0) } ?? Data()
		guard let decoded = try? JSONDecoder().decode(Reply.self, from: line) else {
			throw RPCError.invalid("Computerd sent no reply to \(method)")
		}
		if let error = decoded.error { throw RPCError(error.data?.kind ?? .invalid, error.message) }
		return decoded.result ?? .null
	}
}
