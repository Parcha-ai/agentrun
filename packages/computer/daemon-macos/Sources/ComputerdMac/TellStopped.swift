#if os(macOS)
import ComputerdKit
import Foundation
import Network

/// Tells the server that the person at this Mac pressed Stop: one socket, opened to be closed with 4410. Over Network, not
/// URLSession: cancel(with:) there ends the connection and sends no close frame at all (read as bytes on macOS 26), and
/// the server would take the Stop for a lost line.
enum TellStopped {
	/// True once the server answered with the same code. A close of its own (it restarts, or it knows this Mac no more) is
	/// no answer: it may have come before ours was read. Nothing else it sends is answered.
	static func tell(_ settings: AttachSettings, token: String, within seconds: Double = 5) async -> Bool {
		guard let url = try? settings.attachURL() else { return false }
		let options = NWProtocolWebSocket.Options()
		options.autoReplyPing = true
		options.maximumMessageSize = Limits.maxLineBytes
		options.setSubprotocols([Attach.subprotocol])
		options.setAdditionalHeaders([("Authorization", "Bearer \(token)")])
		let parameters: NWParameters = url.scheme == "wss" ? .tls : .tcp
		parameters.defaultProtocolStack.applicationProtocols.insert(options, at: 0)
		let line = NWConnection(to: .url(url), using: parameters)
		let queue = DispatchQueue(label: "computerd.stop")
		return await withCheckedContinuation { done in
			// All on the queue.
			var ended = false
			let end = { (told: Bool, why: String) in
				if ended { return }
				ended = true
				if !told { log("attach: the Stop is not told yet: \(why)") }
				line.cancel()
				done.resume(returning: told)
			}
			func hear() {
				line.receiveMessage { _, context, _, error in
					let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
					if let meta, meta.opcode == .close {
						if case .privateCode(let code) = meta.closeCode { return end(Int(code) == Attach.Close.stopped, "the server closed with \(code)") }
						return end(false, "the server closed with \(meta.closeCode)")
					}
					if error != nil || context == nil { return end(false, "no answer: \(error.map { "\($0)" } ?? "the line ended")") }
					hear()
				}
			}
			line.stateUpdateHandler = { state in
				switch state {
				case .ready:
					let close = NWProtocolWebSocket.Metadata(opcode: .close)
					close.closeCode = .privateCode(UInt16(Attach.Close.stopped))
					line.send(content: nil, contentContext: .init(identifier: "stop", metadata: [close]), isComplete: true, completion: .contentProcessed { if let error = $0 { end(false, "\(error)") } })
					hear()
				// Once both sides have closed the line it can say "not connected" a moment before it hands over the server's close.
				case .failed(let error): queue.asyncAfter(deadline: .now() + 0.3) { end(false, "\(error)") }
				case .waiting, .cancelled: end(false, "\(state)")
				default: break
				}
			}
			line.start(queue: queue)
			queue.asyncAfter(deadline: .now() + seconds) { end(false, "no answer in \(seconds) s") }
		}
	}
}
#endif
