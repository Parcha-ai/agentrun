// computerd: the command line beside Computerd.app. It never holds a grant itself: it relays to the app's socket, so
// macOS judges every action by the app's signature, wherever the command was started (an SSH session in a VM, a
// terminal, a harness).
//
//   computerd [stdio]                  relay stdin and stdout to the app: the computer protocol's stdio binding
//   computerd hello                    print the app's hello (its features, with the reason each is off)
//   computerd pair SERVER CODE [NAME]  pair this Mac with a server, by the code its console shows, so the app dials it;
//                                      asks first whose computer it becomes (--yes: a script at a server of its own)
//   computerd unpair                   forget the server and the token
//
// pair and unpair are control calls on the app's socket: the agent pairs, in the login session, so its token goes into
// the keychain even when this command runs over SSH, where the keychain refuses a write ("User interaction is not
// allowed"). The control calls are served on the socket only, never over attach.
import ComputerdKit
import Foundation
#if canImport(Darwin)
import Darwin
#else
import Glibc
#endif

func fail(_ words: String) -> Never {
	FileHandle.standardError.write(Data("computerd: \(words)\n".utf8))
	exit(1)
}

func connectOrFail() -> Int32 {
	do {
		return try UnixSocket.connect(Paths.socket)
	} catch let error as RPCError {
		fail(error.message)
	} catch {
		fail("\(error)")
	}
}

/// Copies stdin to the socket and the socket to stdout until the app closes it. The end of stdin closes the socket's
/// write half, so replies still running come back before the relay exits.
func relay() -> Never {
	signal(SIGPIPE, SIG_IGN)
	let fd = connectOrFail()
	let input = Thread {
		var buffer = [UInt8](repeating: 0, count: 64 * 1024)
		while true {
			let n = buffer.withUnsafeMutableBytes { read(0, $0.baseAddress, $0.count) }
			if n < 0 && errno == EINTR { continue }
			if n <= 0 { break }
			if !FDOutput.writeAll(fd, Data(buffer[0..<n])) { break }
		}
		shutdown(fd, Int32(SHUT_WR))
	}
	input.start()
	var buffer = [UInt8](repeating: 0, count: 64 * 1024)
	while true {
		let n = buffer.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
		if n < 0 && errno == EINTR { continue }
		if n <= 0 { break }
		if !FDOutput.writeAll(1, Data(buffer[0..<n])) { break }
	}
	exit(0)
}

/// One request and its reply, printed.
func hello() -> Never {
	let fd = connectOrFail()
	_ = FDOutput.writeAll(fd, Data("{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hello\",\"params\":{\"client\":\"computerd-cli\"}}\n".utf8))
	var reply = Data()
	var buffer = [UInt8](repeating: 0, count: 64 * 1024)
	while !reply.contains(10) {
		let n = buffer.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
		if n <= 0 { break }
		reply.append(contentsOf: buffer[0..<n])
	}
	guard let line = reply.split(separator: 10).first,
		let json = try? JSONSerialization.jsonObject(with: Data(line)),
		let pretty = try? JSONSerialization.data(withJSONObject: json, options: [.prettyPrinted, .sortedKeys])
	else { fail("Computerd sent no reply") }
	FileHandle.standardOutput.write(pretty + Data("\n".utf8))
	exit(0)
}

/// One control call to the app (Control), its reply.
func control(_ method: String, _ params: JSON?) -> JSON {
	do {
		return try LocalCall.call(method, params)
	} catch let error as RPCError {
		fail(error.message)
	} catch {
		fail("\(error)")
	}
}

let usage = "usage: computerd [stdio] | hello | pair [--yes] SERVER CODE [NAME] | unpair"
let args = Array(CommandLine.arguments.dropFirst())
switch args.first {
case nil, "stdio": relay()
case "hello": hello()
case "pair":
	let yes = args.contains("--yes")
	let given = args.filter { $0 != "--yes" }
	guard given.count == 3 || given.count == 4 else { fail("usage: computerd pair [--yes] https://<server> <code from its console> [a name for this Mac]") }
	let reply: JSON
	do {
		reply = try PairByLine.run(PairParams(server: given[1], code: given[2], name: given.count == 4 ? given[3] : nil), yes: yes, read: isatty(0) == 1 ? { readLine() } : nil, say: { FileHandle.standardError.write(Data(($0 + "\n").utf8)) }) { control($0, try Coders.json($1)) }
	} catch { fail((error as? RPCError)?.message ?? "\(error)") }
	print("paired with \(reply["server"]?.stringValue ?? "?") as computer \(reply["computer"]?.stringValue ?? "?")")
	exit(0)
case "unpair":
	_ = control(Control.unpair, .object([:]))
	print("unpaired")
	exit(0)
case "-h", "--help", "help":
	print(usage)
	exit(0)
default:
	fail("unknown command \(args[0]): \(usage)")
}
