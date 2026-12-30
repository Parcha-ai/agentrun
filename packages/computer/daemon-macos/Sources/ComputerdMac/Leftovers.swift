#if os(macOS)
import Darwin
import Foundation

/// What an agent's commands left running here. Exec ends a command with its process group, but a program that made
/// itself a session of its own is in no group of ours any more. macOS still knows which app is responsible for it, as
/// its privacy prompts name that app. What launchd starts, or an app opened with `open`, is responsible for itself: that
/// is not found, and nothing here says it is.
public enum Leftovers {
	/// Private, so found at run time; where it is missing nothing is found and nothing is ended.
	private static let responsible: (@convention(c) (pid_t) -> pid_t)? = {
		guard let found = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "responsibility_get_pid_responsible_for_pid") else { return nil }
		return unsafeBitCast(found, to: (@convention(c) (pid_t) -> pid_t).self)
	}()

	static func of(_ app: pid_t) -> [pid_t] {
		guard let responsible, responsible(app) == app else { return [] }
		var pids = [pid_t](repeating: 0, count: Int(proc_listallpids(nil, 0)) + 256)
		let count = proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size))
		return pids.prefix(max(0, Int(count))).filter { $0 > 1 && $0 != app && responsible($0) == app && !isService($0) }
	}

	/// A framework's own helper, which macOS runs for the app.
	private static func isService(_ pid: pid_t) -> Bool {
		var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
		guard proc_pidpath(pid, &path, UInt32(path.count)) > 0 else { return false }
		return String(cString: path).contains(".xpc/Contents/MacOS/")
	}

	/// SIGTERM, then SIGKILL 2 s later, as Exec does. Answers after 5 s at most, whatever still runs.
	public static func end(of app: pid_t = getpid()) async {
		let from = Date()
		var asked = Set<pid_t>()
		while Date().timeIntervalSince(from) < 5 {
			let left = of(app)
			if left.isEmpty { return }
			let late = Date().timeIntervalSince(from) >= 2
			for pid in left where late || asked.insert(pid).inserted { kill(pid, late ? SIGKILL : SIGTERM) }
			try? await Task.sleep(nanoseconds: 50_000_000)
		}
		log("still running after Stop: \(of(app))")
	}
}
#endif
