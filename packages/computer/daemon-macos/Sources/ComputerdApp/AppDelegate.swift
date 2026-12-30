#if os(macOS)
import AppKit
import ComputerdKit
import ComputerdMac
import Foundation

/// The app runs in one of two ways. Started by launchd as the LaunchAgent (or with COMPUTERD_SERVE=1), it serves the
/// socket, dials the paired server and keeps a menu bar item. Opened by a person, it installs the LaunchAgent (Agent),
/// shows the grants window while a grant is missing and then the onboarding window, and quits when the last window
/// closes. COMPUTERD_HEADLESS=1 (CI) shows nothing at all.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
	var server: SocketServer?
	var attach: AttachClient?
	var statusItem: NSStatusItem?
	var grants: GrantsWindow?
	var onboarding: Onboarding?
	var attachStatus = "Not added yet"
	var stop = PersonStop()
	let environment = ProcessInfo.processInfo.environment
	var headless: Bool { environment["COMPUTERD_HEADLESS"] == "1" }
	/// launchd names a job's processes by its label; an app opened from the Finder gets another name.
	var serving: Bool { environment["XPC_SERVICE_NAME"] == AttachSettings.agentLabel || environment["COMPUTERD_SERVE"] == "1" }

	func applicationDidFinishLaunching(_ notification: Notification) {
		log("Computerd \(driverVersion) starting (\(serving ? "serving" : "settings")); macOS \(ProcessInfo.processInfo.operatingSystemVersionString)")
		let missing = Permissions.missing.map(\.rawValue)
		log(missing.isEmpty ? "every grant is in place" : "not granted yet: \(missing.joined(separator: ", "))")
		guard serving else {
			// The grants alone (--until-granted) leave the LaunchAgent as it is: whoever opened the window so set it up.
			if !untilGranted { Agent.install() }
			showOnboarding()
			return
		}
		// Pairing sends the server the hello its attached connection will answer: what the owner grants it, no more.
		let controls = Pairing.controls(hello: { MacPlatform.driver(.attached).hello() }, changed: { [weak self] in
			Task { @MainActor in
				self?.stop.read()
				self?.startAttach()
			}
		})
		let server = SocketServer(auth: PeerAuth(), makeDriver: { MacPlatform.driver(.local) }, controls: controls)
		do {
			try server.start()
		} catch {
			log("cannot serve the socket: \(error)")
			exit(1)
		}
		self.server = server
		startAttach()
		if !headless { makeStatusItem() }
	}

	func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
		if !headless { showOnboarding() }
		return false
	}

	func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { !serving }

	/// Dials the paired server, if there is one.
	func startAttach() {
		attach?.stop()
		attach = nil
		guard let settings = stop.settings else {
			setStatus("Not added yet")
			return
		}
		let token: String
		do {
			token = try Keychain.token(computer: settings.computer)
		} catch {
			log("attach: \(error)")
			setStatus("This Mac's key is gone. \(Attach.addAgain)")
			return
		}
		let client = AttachClient(settings: settings, token: token, paused: stop.stopped, untold: stop.untold, makeDriver: { MacPlatform.driver(.attached) }, onTold: { [weak self] in
			Task { @MainActor in
				self?.stop.told()
				self?.setStatus(self?.attachStatus ?? "")
			}
		}) { [weak self] words in
			Task { @MainActor in self?.setStatus(words) }
		}
		attach = client
		setStatus("Connecting…")
		client.start()
	}

	/// Stop the Agent ends what an agent does here and the run that holds this Mac. Allow Agents Again dials the server
	/// again. Its work ends first and the file is written after: nothing an agent did to the file keeps it going.
	@objc func toggleStop() {
		if stop.stopped {
			stop.allow()
			stop.keep()
			startAttach()
		} else {
			stop.press()
			attach?.stopByPerson()
			stop.keep()
			if !stop.kept { log("Stop is not kept for the next start: \(Paths.attach) cannot be written") }
			setStatus(attachStatus)
		}
	}

	func setStatus(_ words: String) {
		attachStatus = stop.words ?? words
		onboarding?.refresh()
		statusItem?.menu?.item(withTag: 1)?.title = attachStatus
		let button = statusItem?.menu?.item(withTag: 2)
		button?.isHidden = attach == nil && !stop.stopped
		button?.title = stop.stopped ? "Allow Agents Again" : "Stop the Agent"
	}

	func makeStatusItem() {
		let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
		item.button?.title = "⌘D"
		item.button?.toolTip = "Computerd"
		let menu = NSMenu()
		let status = NSMenuItem(title: attachStatus, action: nil, keyEquivalent: "")
		status.tag = 1
		status.isEnabled = false
		menu.addItem(status)
		menu.addItem(.separator())
		let button = NSMenuItem(title: "Stop the Agent", action: #selector(toggleStop), keyEquivalent: "")
		button.tag = 2
		button.target = self
		menu.addItem(button)
		menu.addItem(NSMenuItem(title: "Settings…", action: #selector(openOnboarding), keyEquivalent: ""))
		menu.addItem(NSMenuItem(title: "Quit Computerd", action: #selector(quit), keyEquivalent: "q"))
		for entry in menu.items where entry.action == #selector(openOnboarding) || entry.action == #selector(quit) { entry.target = self }
		item.menu = menu
		statusItem = item
		setStatus(attachStatus)
	}

	/// launchd starts the program again whenever it ends. To stay away its job goes too: until the next sign-in, or until
	/// somebody opens the program. An agent's work here ends first, as whoever quits takes it to be over.
	@objc func quit() {
		statusItem.map(NSStatusBar.system.removeStatusItem)
		statusItem = nil
		Task {
			// Not added anywhere, it can still have worked over SSH.
			if let attach { await attach.quit() } else { await Leftovers.end() }
			Agent.unload()
			NSApp.terminate(nil)
		}
	}

	@objc func openOnboarding() {
		showOnboarding()
	}

	/// Opened with --until-granted (the Mac mini's bootstrap does), the app's job is the grants alone: the grants window,
	/// which closes once every grant is on, even when they all were when it opened, and nothing after it.
	var untilGranted: Bool { CommandLine.arguments.contains("--until-granted") }

	/// The grants window while a grant is missing (or for the grants alone), else the onboarding window.
	func showOnboarding() {
		if untilGranted || !Permissions.missing.isEmpty { showGrants() } else { showSettings() }
	}

	func showGrants() {
		if grants == nil {
			grants = GrantsWindow(panes: Permissions.panes, onDone: { [weak self] in
				// Before the grants window goes, so the app still has a window and does not quit.
				guard let self, !self.untilGranted else { return }
				self.showSettings()
			}, onClose: { [weak self] in self?.grants = nil })
		}
		grants?.show()
	}

	func showSettings() {
		if onboarding == nil { onboarding = Onboarding(app: self) }
		onboarding?.show()
	}
}
#endif
