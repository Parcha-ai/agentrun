#if os(macOS)
import ComputerdKit
import Foundation

/// The attach binding's driver side: dials the server, answers its calls over text frames, pings every 20 s, and
/// dials again after a drop, unless the close needs a person (pair again, update).
public final class AttachClient: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {
	let settings: AttachSettings
	let token: String
	let makeDriver: @Sendable () -> Driver
	/// Called under the lock: never call back into this client from it.
	let onStatus: @Sendable (String) -> Void
	private var session: URLSession!
	private let lock = NSLock()
	private var closes: [Int: Int] = [:]

	/// paused, untold: the person's Stop as it stands (PersonStop). onTold: the server has heard it.
	public init(settings: AttachSettings, token: String, paused: Bool = false, untold: Bool = false, makeDriver: @escaping @Sendable () -> Driver, onTold: @escaping @Sendable () -> Void = {}, onStatus: @escaping @Sendable (String) -> Void) {
		self.paused = paused
		self.untold = untold
		self.onTold = onTold
		self.settings = settings
		self.token = token
		self.makeDriver = makeDriver
		self.onStatus = onStatus
		super.init()
		session = URLSession(configuration: .default, delegate: self, delegateQueue: nil)
	}

	private var stopped = false
	private var current: URLSessionWebSocketTask?
	/// While paused only an untold Stop is dialed for, and nothing the server sends is answered.
	private var paused: Bool
	private var untold: Bool
	private var hurry = false
	private var telling: Task<Bool, Never>?
	/// What the live socket's lines go into: finished, all it works on ends.
	private var work: AsyncStream<Line>.Continuation?
	private var nap: Task<Void, Never>?
	/// When the live socket opened, on the system's clock that no one sets.
	private var openedAt: TimeInterval?
	/// Says that this Mac isn't connected once a moved line is not back soon. Until then no dial that fails says so.
	private var late: Task<Void, Never>?
	private static let notConnected = "Not connected. Trying again…"
	private let onTold: @Sendable () -> Void

	public func start() {
		Task { await self.run() }
	}

	/// Closes the socket (1001) and dials no more.
	public func stop() {
		lock.lock()
		stopped = true
		let task = current
		lock.unlock()
		task?.cancel(with: .goingAway, reason: nil)
	}

	/// The person quits the program: what an agent does here ends as at a Stop, with what it left behind. The server is told
	/// nothing, its line goes. Answers once all of it has ended.
	public func quit() async {
		let (work, task) = lock.withLock { () -> (AsyncStream<Line>.Continuation?, URLSessionWebSocketTask?) in
			stopped = true
			return (self.work, current)
		}
		work?.finish()
		task?.cancel(with: .goingAway, reason: nil)
		await Leftovers.end()
	}

	/// The person pressed Stop: every step and command under way ends at once, and nothing more is taken or answered. The
	/// server is told meanwhile on a socket of its own (TellStopped), and only then the silent one goes: were it the first
	/// to go, the run would read of a lost line and could take another step before the Stop comes.
	public func stopByPerson() {
		lock.lock()
		paused = true
		untold = true
		hurry = true
		_ = tell()
		let work = work, waiting = nap
		lock.unlock()
		log("attach: the person at this Mac pressed Stop")
		work?.finish()
		waiting?.cancel()
		Task { await Leftovers.end() }
	}

	/// One telling at a time: whoever asks while one is under way gets that one. Called with the lock held.
	private func tell() -> Task<Bool, Never> {
		if let telling { return telling }
		let (settings, token) = (settings, token)
		let started = Task { await TellStopped.tell(settings, token: token) }
		telling = started
		return started
	}

	/// Whether the server is not to be answered: stopped, or a Stop is still to be told, or this line is given up.
	private var silent: Bool { lock.withLock { paused || untold || stopped } }

	var isStopped: Bool {
		lock.lock()
		defer { lock.unlock() }
		return stopped
	}

	func run() async {
		// The session retains its delegate (this client): let it go when the client dials no more, or every re-pair
		// leaves another client and session alive.
		defer { session.finishTasksAndInvalidate() }
		var wait = Attach.RedialWait()
		while !isStopped {
			if let telling = lock.withLock({ untold ? tell() : nil }) {
				let told = await telling.value
				if isStopped { return }
				lock.withLock {
					self.telling = nil
					if told { untold = false }
				}
				if told {
					log("attach: the server knows that this Mac was stopped")
					onTold()
					wait.restart()
				}
			}
			if lock.withLock({ paused && !untold }) { return }
			// While a Stop is untold this only asks why: a socket that opens is dropped unanswered.
			let code = await dialOnce()
			let now = ProcessInfo.processInfo.systemUptime
			let (pressed, stood) = lock.withLock { () -> (Bool, TimeInterval) in
				defer { (hurry, openedAt) = (false, nil) }
				return (hurry, openedAt.map { now - $0 } ?? 0)
			}
			// Removed at the server: what an agent left here ends as at a Stop.
			if pressed || code == Attach.Close.unauthorized { await Leftovers.end() }
			if isStopped { return }
			if pressed {
				wait.restart()
				continue
			}
			if let why = Attach.stop(code) {
				log("attach: stopped (\(code)): \(why)")
				lock.withLock {
					late?.cancel()
					late = nil
					onStatus(why)
				}
				return
			}
			let (delay, moved) = wait.after(code, stoodMs: stood * 1000, nowMs: now * 1000)
			log("attach: closed (\(code)), dialing again in \(delay) ms")
			lock.withLock {
				if late != nil { return }
				if moved { sayIfLate() } else { onStatus(Self.notConnected) }
			}
			let sleep = Task { _ = try? await Task.sleep(nanoseconds: UInt64(delay) * 1_000_000) }
			// A Stop pressed since the dial ended does not wait.
			if lock.withLock({ () -> Bool in nap = sleep; return hurry }) { sleep.cancel() }
			await sleep.value
			lock.withLock { (nap, hurry) = (nil, false) }
		}
	}

	/// The server moved the line and it is back in a second: nobody is told, unless it is not back after five. Called with the lock held.
	private func sayIfLate() {
		late = Task { [weak self] in
			try? await Task.sleep(nanoseconds: 5_000_000_000)
			guard let self else { return }
			self.lock.withLock {
				if Task.isCancelled { return }
				self.late = nil
				if !self.paused, !self.stopped { self.onStatus(Self.notConnected) }
			}
		}
	}

	/// One socket, from dial to close; answers its close code (1006 when it closed without one).
	func dialOnce() async -> Int {
		let url: URL
		do {
			url = try settings.attachURL()
		} catch {
			log("attach: \(error)")
			return Attach.Close.mismatch
		}
		var request = URLRequest(url: url)
		request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
		request.setValue(Attach.subprotocol, forHTTPHeaderField: "Sec-WebSocket-Protocol")
		let task = session.webSocketTask(with: request)
		task.maximumMessageSize = Limits.maxLineBytes
		// Stored under the lock that stop() takes, and only while not stopped: an unpair between run()'s check and here
		// must not leave a socket with the old token that stop() never saw.
		let live = lock.withLock { () -> Bool in
			if stopped { return false }
			current = task
			return true
		}
		guard live else { return Int(URLSessionWebSocketTask.CloseCode.goingAway.rawValue) }
		task.resume()

		let driver = makeDriver()
		let connection = Connection(router: driver.router(), output: WebSocketOutput(task: task, silent: { [weak self] in self?.silent ?? true }))
		let heard = Heard()
		let (lines, input) = AsyncStream<Line>.makeStream()
		lock.withLock {
			work = input
			// Pressed since this dial began: there was nothing to finish then.
			if hurry { input.finish() }
		}
		let reader = Task {
			reading: while true {
				let message: URLSessionWebSocketTask.Message
				do {
					message = try await task.receive()
				} catch {
					break reading
				}
				heard.now()
				if self.silent { continue }
				switch message {
				case .string(let text):
					input.yield(.data(Data(text.utf8)))
				case .data:
					task.cancel(with: .unsupportedData, reason: nil)
					break reading
				@unknown default:
					break reading
				}
			}
			input.finish()
		}
		let pinger = Task {
			while !Task.isCancelled {
				try? await Task.sleep(nanoseconds: UInt64(Attach.heartbeatMs) * 1_000_000)
				if Task.isCancelled { return }
				if heard.ms() > Double(Attach.idleMs) {
					log("attach: nothing heard for \(Attach.idleMs / 1000) s")
					task.cancel(with: URLSessionWebSocketTask.CloseCode(rawValue: Attach.Close.idle) ?? .goingAway, reason: nil)
					return
				}
				task.sendPing { error in if error == nil { heard.now() } }
			}
		}
		// A line that came before a Stop and waits still is not begun after it.
		await connection.serve(lines.filter { [weak self] _ in self?.silent == false })
		pinger.cancel()
		reader.cancel()
		await driver.close()
		if let telling = lock.withLock({ telling }) { _ = await telling.value }
		if task.state == .running { task.cancel(with: .goingAway, reason: nil) }
		return closeCode(task)
	}

	func closeCode(_ task: URLSessionWebSocketTask) -> Int {
		if let http = task.response as? HTTPURLResponse, http.statusCode != 101 {
			switch http.statusCode {
			case 401, 403: return Attach.Close.unauthorized
			case 426: return Attach.Close.protocol
			default: return 1006
			}
		}
		lock.lock()
		let seen = closes.removeValue(forKey: task.taskIdentifier)
		lock.unlock()
		if let seen, seen != 0 { return seen }
		let code = task.closeCode.rawValue
		return code == 0 ? 1006 : code
	}

	public func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didOpenWithProtocol chosen: String?) {
		guard chosen == Attach.subprotocol else {
			log("attach: the server chose the subprotocol \(chosen ?? "none"), not \(Attach.subprotocol)")
			webSocketTask.cancel(with: URLSessionWebSocketTask.CloseCode(rawValue: Attach.Close.protocol) ?? .protocolError, reason: nil)
			return
		}
		if silent { return webSocketTask.cancel(with: .goingAway, reason: nil) }
		log("attach: up to \(settings.server) as computer \(settings.computer)")
		lock.withLock {
			openedAt = ProcessInfo.processInfo.systemUptime
			late?.cancel()
			late = nil
			onStatus("Connected")
		}
	}

	public func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask, didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
		lock.lock()
		closes[webSocketTask.taskIdentifier] = closeCode.rawValue
		lock.unlock()
	}
}

/// When anything (a message, a pong) last came in.
final class Heard: @unchecked Sendable {
	private let lock = NSLock()
	private var at = Date()

	func now() {
		lock.lock()
		at = Date()
		lock.unlock()
	}

	func ms() -> Double {
		lock.lock()
		defer { lock.unlock() }
		return Date().timeIntervalSince(at) * 1000
	}
}

/// Replies as text frames, one message each, with no newline.
actor WebSocketOutput: LineOutput {
	let task: URLSessionWebSocketTask

	/// After a Stop: what was under way ends unanswered.
	let silent: @Sendable () -> Bool

	init(task: URLSessionWebSocketTask, silent: @escaping @Sendable () -> Bool) {
		self.task = task
		self.silent = silent
	}

	func send(_ line: Data) async {
		if silent() { return }
		try? await task.send(.string(String(decoding: line, as: UTF8.self)))
	}
}
#endif
