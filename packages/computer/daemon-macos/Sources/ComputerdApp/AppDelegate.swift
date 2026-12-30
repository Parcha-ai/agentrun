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
	var attachStatus = "Not paired"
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
			setStatus("Not paired")
			return
		}
		let token: String
		do {
			token = try Keychain.token(computer: settings.computer)
		} catch {
			log("attach: \(error)")
			setStatus("Not paired: the token is missing from the keychain")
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
		setStatus("Dialing \(settings.server)")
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
		menu.addItem(NSMenuItem(title: "Grants and Pairing…", action: #selector(openOnboarding), keyEquivalent: ""))
		menu.addItem(NSMenuItem(title: "Quit Computerd", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
		for entry in menu.items where entry.action == #selector(openOnboarding) { entry.target = self }
		item.menu = menu
		statusItem = item
		setStatus(attachStatus)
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

/// The window after the grants: their state with a way back to the grants window, the capture alert, the agent, and
/// pairing. It closes itself once every grant is on and it is paired or pairing is put off, so it never sits over the
/// windows an agent works in.
@MainActor
final class Onboarding: NSObject, NSWindowDelegate {
	weak var app: AppDelegate?
	let window: NSWindow
	let grantsState = NSTextField(labelWithString: "")
	let grantsButton = NSButton(title: "Show…", target: nil, action: nil)
	let alertState = NSTextField(labelWithString: "")
	let alertButton = NSButton(title: "Raise it now", target: nil, action: nil)
	let agentState = NSTextField(labelWithString: "")
	let agentButton = NSButton(title: "Remove", target: nil, action: nil)
	let pairState = NSTextField(wrappingLabelWithString: "")
	let serverField = NSTextField(string: "")
	let codeField = NSTextField(string: "")
	let pairButton = NSButton(title: "Continue", target: nil, action: nil)
	let laterButton = NSButton(title: "Not now", target: nil, action: nil)
	/// Whose this computer becomes: asked between the code and the pairing, in place of the two fields.
	let askWarning = NSTextField(wrappingLabelWithString: "")
	let askQuestion = NSTextField(wrappingLabelWithString: "")
	let addButton = NSButton(title: "Add this Mac", target: nil, action: nil)
	let noButton = NSButton(title: "No", target: nil, action: nil)
	lazy var entryTitle = label("Add this Mac: make a code on the server's Computers page, and enter the server's address and the code here (or run computerd pair SERVER CODE).", bold: true)
	let entry = NSStackView()
	let ask = NSStackView()
	var asked: PairParams?
	var added = false
	/// Said in place of the state: what is under way, or why this Mac was not added.
	var waiting: String?
	var timer: Timer?
	/// The person chose to pair later (Not now).
	var pairingPutOff = false
	/// The window closes itself once its job is done. Set when it opens with something left to do, so a window opened
	/// to look at a finished setup stays until it is closed.
	var closeWhenDone = false

	/// Every grant on, and paired or pairing put off: nothing is left for this window.
	var done: Bool { Permissions.missing.isEmpty && (pairingPutOff || AttachSettings.load() != nil) }

	init(app: AppDelegate) {
		self.app = app
		window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 560, height: 420), styleMask: [.titled, .closable], backing: .buffered, defer: false)
		super.init()
		window.title = "Computerd"
		window.isReleasedWhenClosed = false
		window.delegate = self
		build()
	}

	func label(_ text: String, bold: Bool = false) -> NSTextField {
		let field = NSTextField(wrappingLabelWithString: text)
		if bold { field.font = .boldSystemFont(ofSize: NSFont.systemFontSize) }
		return field
	}

	func build() {
		let stack = NSStackView()
		stack.orientation = .vertical
		stack.alignment = .leading
		stack.spacing = 10
		stack.edgeInsets = NSEdgeInsets(top: 20, left: 20, bottom: 20, right: 20)
		stack.addArrangedSubview(label("Computerd lets an agent use this Mac's apps, as the computer protocol asks.", bold: true))
		grantsButton.target = self
		grantsButton.action = #selector(showGrants)
		let grantsRow = NSStackView(views: [label("Grants: \(Permissions.Grant.allCases.map(\.rawValue).joined(separator: ", ")), which only you can give."), grantsState, grantsButton])
		grantsRow.orientation = .horizontal
		stack.addArrangedSubview(grantsRow)
		alertButton.target = self
		alertButton.action = #selector(raiseAlert)
		let alertRow = NSStackView(views: [label("The screen capture alert: macOS asks once whether Computerd may read the screen directly. Answer it now, not mid-task."), alertState, alertButton])
		alertRow.orientation = .horizontal
		stack.addArrangedSubview(alertRow)
		agentButton.target = self
		agentButton.action = #selector(toggleAgent)
		let agentRow = NSStackView(views: [label("Background agent: runs Computerd at login."), agentState, agentButton])
		agentRow.orientation = .horizontal
		stack.addArrangedSubview(agentRow)
		stack.addArrangedSubview(entryTitle)
		serverField.placeholderString = "https://agentrun.example"
		codeField.placeholderString = "K7PD-W3QX"
		pairButton.target = self
		pairButton.action = #selector(pair)
		laterButton.target = self
		laterButton.action = #selector(later)
		for view in [serverField, codeField, pairButton, laterButton] { entry.addArrangedSubview(view) }
		entry.orientation = .horizontal
		codeField.widthAnchor.constraint(equalToConstant: 110).isActive = true
		stack.addArrangedSubview(entry)
		askWarning.textColor = .systemRed
		askWarning.font = .boldSystemFont(ofSize: NSFont.systemFontSize)
		askQuestion.font = .boldSystemFont(ofSize: NSFont.systemFontSize)
		addButton.target = self
		addButton.action = #selector(add)
		noButton.target = self
		noButton.action = #selector(dontAdd)
		// Return says No, as nothing should be added by a key pressed too often.
		noButton.keyEquivalent = "\r"
		let answers = NSStackView(views: [addButton, noButton])
		answers.orientation = .horizontal
		for view in [askWarning, askQuestion, label(PairOwner.hint), answers] { ask.addArrangedSubview(view) }
		ask.orientation = .vertical
		ask.alignment = .leading
		ask.isHidden = true
		stack.addArrangedSubview(ask)
		stack.addArrangedSubview(pairState)
		// As wide as the window, its edges left free, and what room is left over stays under the last row.
		for row in stack.arrangedSubviews { row.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -40).isActive = true }
		for view in [grantsState, grantsButton, alertState, alertButton, agentState, agentButton, codeField, pairButton, laterButton] as [NSView] {
			view.setContentCompressionResistancePriority(.required, for: .horizontal)
			view.setContentHuggingPriority(.required, for: .horizontal)
		}
		let rest = NSView()
		rest.setContentHuggingPriority(.init(1), for: .vertical)
		stack.addArrangedSubview(rest)
		stack.distribution = .fill
		window.contentView = stack
	}

	func show() {
		closeWhenDone = !done
		refresh()
		window.center()
		window.makeKeyAndOrderFront(nil)
		NSApp.activate()
		// Grants change in System Settings, not here: look again each second while the window is open.
		timer?.invalidate()
		timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
			MainActor.assumeIsolated { self?.refresh() }
		}
	}

	func windowWillClose(_ notification: Notification) {
		timer?.invalidate()
		timer = nil
	}

	func refresh() {
		let missing = Permissions.missing.map(\.rawValue)
		grantsState.stringValue = missing.isEmpty ? "All on" : "Missing: \(missing.joined(separator: ", "))"
		let raised = Permissions.captureAlertRaised
		alertState.stringValue = raised ? "Answered" : "Not yet"
		alertButton.isEnabled = !raised && Permissions.Grant.screenRecording.granted
		agentState.stringValue = Agent.state
		agentButton.title = FileManager.default.fileExists(atPath: Agent.plistPath) ? "Remove" : "Install"
		if app?.serving == true {
			let status = app?.attachStatus ?? "", settings = app?.stop.settings
			added = settings != nil && !status.hasPrefix(AttachClient.over) && !status.hasPrefix("Not paired")
			pairState.stringValue = settings.map { "This Mac works for \($0.worksFor)\n\(status)" } ?? ""
		} else {
			added = AttachSettings.load() != nil
			pairState.stringValue = AttachSettings.load().map { "This Mac works for \($0.worksFor)" } ?? (pairingPutOff ? "Not paired: pair later from the menu bar item's Grants and Pairing…" : "")
		}
		if let waiting { pairState.stringValue = waiting }
		draw()
		laterButton.isEnabled = !pairingPutOff && AttachSettings.load() == nil
		if closeWhenDone && done && window.isVisible {
			// A moment with every row ticked, then the window goes: on a desktop an agent uses, it would cover the
			// windows it works in.
			closeWhenDone = false
			DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in self?.window.close() }
		}
	}

	/// The fields, or the question alone, or, once this Mac is added and nothing asks for it anew, only whom it works for.
	func draw() {
		ask.isHidden = asked == nil
		entry.isHidden = asked != nil || added
		entryTitle.isHidden = asked == nil && added
		pairState.isHidden = asked != nil || pairState.stringValue.isEmpty
	}

	@objc func later() {
		pairingPutOff = true
		refresh()
	}

	/// Remove boots the agent out and deletes its plist; Install puts it back.
	@objc func toggleAgent() {
		if FileManager.default.fileExists(atPath: Agent.plistPath) {
			Agent.remove()
		} else if let why = Agent.install() {
			agentState.stringValue = "Not installed: \(why)"
			return
		}
		refresh()
	}

	@objc func showGrants() {
		app?.showGrants()
	}

	@objc func raiseAlert() {
		Task {
			let why = await Permissions.raiseCaptureAlert()
			await MainActor.run {
				if let why { self.alertState.stringValue = "Not raised: \(why)" } else { self.refresh() }
			}
		}
	}

	/// The code's owner first. The agent asks and pairs, as for the command line: it owns the keychain, and dials once paired.
	@objc func pair() {
		let typed = PairParams(server: serverField.stringValue.trimmingCharacters(in: .whitespaces), code: codeField.stringValue)
		call(Control.owner, typed, "Asking whose code this is…") { (whose: PairOwner) in
			var next = typed
			next.owner = whose.owner
			self.show(whose, next)
		}
	}

	func show(_ whose: PairOwner, _ params: PairParams) {
		asked = params
		askWarning.stringValue = whose.warning ?? ""
		askWarning.isHidden = whose.warning == nil
		askQuestion.stringValue = whose.question
		draw()
	}

	@objc func dontAdd() {
		asked = nil
		draw()
	}

	@objc func add() {
		guard let params = asked else { return }
		dontAdd()
		call(Control.pair, params, "Adding this Mac…") { (settings: AttachSettings) in
			self.codeField.stringValue = ""
			self.pairState.stringValue = "This Mac works for \(settings.worksFor)"
		}
	}

	func call<Answer: Decodable & Sendable>(_ method: String, _ params: PairParams, _ meanwhile: String, then: @escaping @MainActor (Answer) -> Void) {
		pairButton.isEnabled = false
		waiting = meanwhile
		refresh()
		Task.detached {
			let got = Result { try Coders.decoder().decode(Answer.self, from: Coders.encode(LocalCall.call(method, Coders.json(params)))) }
			await MainActor.run {
				self.pairButton.isEnabled = true
				switch got {
				case .success(let answer):
					self.waiting = nil
					then(answer)
				case .failure(let error): self.waiting = "Not added: \((error as? RPCError)?.message ?? error.localizedDescription)"
				}
				self.refresh()
			}
		}
	}
}
#endif
