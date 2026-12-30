#if os(macOS)
import AppKit
import ComputerdKit
import ComputerdMac
import Foundation

/// One numbered part of the window: what it is at the left, its state and at most one button at the right edge. Done, it
/// has a tick and its state alone.
@MainActor
final class Part {
	let row = NSStackView()
	/// The title, the words, and what a part has besides.
	let column = NSStackView()
	let number: NSTextField
	let tick = NSImageView()
	let title: NSTextField
	let words = NSTextField(wrappingLabelWithString: "")
	let state = NSTextField(labelWithString: "")
	let button: NSButton

	init(_ number: Int, _ title: String, button: String) {
		self.number = NSTextField(labelWithString: "\(number)")
		self.title = NSTextField(wrappingLabelWithString: title)
		self.button = NSButton(title: button, target: nil, action: nil)
		self.number.textColor = .secondaryLabelColor
		self.number.alignment = .center
		tick.image = NSImage(systemSymbolName: "checkmark.circle.fill", accessibilityDescription: "Done")
		tick.contentTintColor = .systemGreen
		self.title.font = .boldSystemFont(ofSize: NSFont.systemFontSize)
		words.textColor = .secondaryLabelColor
		state.textColor = .secondaryLabelColor
		// As high as the title's first line, so that a number and a tick stand beside it alike.
		let mark = NSView()
		mark.widthAnchor.constraint(equalToConstant: 18).isActive = true
		mark.heightAnchor.constraint(equalToConstant: 17).isActive = true
		for view in [self.number, tick] as [NSView] {
			view.translatesAutoresizingMaskIntoConstraints = false
			mark.addSubview(view)
			view.centerXAnchor.constraint(equalTo: mark.centerXAnchor).isActive = true
			view.centerYAnchor.constraint(equalTo: mark.centerYAnchor).isActive = true
		}
		column.orientation = .vertical
		column.alignment = .leading
		column.spacing = 4
		column.addArrangedSubview(self.title)
		column.addArrangedSubview(words)
		for view in [mark, column, state, self.button] { row.addArrangedSubview(view) }
		row.orientation = .horizontal
		row.alignment = .top
		row.spacing = 10
		row.distribution = .fill
		column.setHuggingPriority(.init(1), for: .horizontal)
		for view in [state, self.button] as [NSView] {
			view.setContentCompressionResistancePriority(.required, for: .horizontal)
			view.setContentHuggingPriority(.required, for: .horizontal)
		}
	}

	func add(_ view: NSView) {
		column.addArrangedSubview(view)
		view.widthAnchor.constraint(equalTo: column.widthAnchor).isActive = true
	}

	/// words: empty shows none. button: whether there is something to press.
	func show(done: Bool, state: String, words: String, button: Bool) {
		number.isHidden = done
		tick.isHidden = !done
		self.state.stringValue = state
		self.state.isHidden = state.isEmpty
		self.words.stringValue = words
		self.words.isHidden = words.isEmpty
		self.button.isHidden = !button
	}
}

/// The program's window: what macOS has to allow, and whom this Mac works for. It closes itself once all of it is done, so
/// it never sits over the windows an agent works in.
@MainActor
final class Onboarding: NSObject, NSWindowDelegate {
	weak var app: AppDelegate?
	let window: NSWindow
	let about = NSTextField(wrappingLabelWithString: "")
	let rights = Part(1, "Allow it in System Settings", button: "Open System Settings")
	let alert = Part(2, "Let macOS ask once", button: "Ask now")
	let start = Part(Permissions.hasCaptureAlert ? 3 : 2, "Start when you sign in", button: "Turn on")
	let mac = Part(Permissions.hasCaptureAlert ? 4 : 3, "Add this Mac", button: "Allow Agents Again")
	let addressField = NSTextField(string: "https://\(Attach.ownHost)")
	let codeField = NSTextField(string: "")
	let pairButton = NSButton(title: "Continue", target: nil, action: nil)
	let entry = NSStackView()
	/// Whose this computer becomes: asked between the code and the adding, in place of the two fields.
	let ask = NSStackView()
	let askWarning = NSTextField(wrappingLabelWithString: "")
	let askQuestion = NSTextField(wrappingLabelWithString: "")
	let addButton = NSButton(title: "Add this Mac", target: nil, action: nil)
	let noButton = NSButton(title: "No", target: nil, action: nil)
	/// Under the fields: what is under way, or why this Mac was not added.
	let note = NSTextField(wrappingLabelWithString: "")
	var asked: PairParams?
	var waiting: String?
	/// Why macOS did not do what a button asked for.
	var alertProblem: String?
	var startProblem = false
	var timer: Timer?
	/// Set when it opens with something left to do, so a window opened to look at a finished setup stays until it is closed.
	var closeWhenDone = false

	init(app: AppDelegate) {
		self.app = app
		window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 580, height: 420), styleMask: [.titled, .closable], backing: .buffered, defer: false)
		super.init()
		window.title = "Computerd"
		window.isReleasedWhenClosed = false
		window.delegate = self
		build()
	}

	func press(_ button: NSButton, _ action: Selector) {
		button.target = self
		button.action = action
	}

	func field(_ name: String, _ field: NSTextField) -> NSStackView {
		let label = NSTextField(labelWithString: name)
		label.font = .systemFont(ofSize: NSFont.smallSystemFontSize)
		label.textColor = .secondaryLabelColor
		field.setAccessibilityLabel(name)
		let both = NSStackView(views: [label, field])
		both.orientation = .vertical
		both.alignment = .leading
		both.spacing = 3
		field.widthAnchor.constraint(equalTo: both.widthAnchor).isActive = true
		return both
	}

	func build() {
		let title = NSTextField(labelWithString: "Let your agents work on this Mac.")
		title.font = .boldSystemFont(ofSize: 17)
		about.textColor = .secondaryLabelColor
		press(rights.button, #selector(showGrants))
		press(alert.button, #selector(raiseAlert))
		press(start.button, #selector(turnOn))
		press(mac.button, #selector(allowAgain))
		press(pairButton, #selector(pair))
		press(addButton, #selector(add))
		press(noButton, #selector(dontAdd))
		// Return says No, as nothing should be added by a key pressed too often.
		noButton.keyEquivalent = "\r"
		codeField.placeholderString = "K7PD-W3QX"
		let code = field("Code", codeField)
		code.widthAnchor.constraint(equalToConstant: 110).isActive = true
		for view in [field("Address", addressField), code, pairButton] { entry.addArrangedSubview(view) }
		entry.orientation = .horizontal
		entry.alignment = .bottom
		askWarning.textColor = .systemRed
		askWarning.font = .boldSystemFont(ofSize: NSFont.systemFontSize)
		askQuestion.font = .boldSystemFont(ofSize: NSFont.systemFontSize)
		let answers = NSStackView(views: [addButton, noButton])
		for view in [askWarning, askQuestion, NSTextField(wrappingLabelWithString: PairOwner.hint), answers] { ask.addArrangedSubview(view) }
		ask.orientation = .vertical
		ask.alignment = .leading
		for view in [entry, ask, note] as [NSView] { mac.add(view) }
		mac.column.setCustomSpacing(10, after: mac.words)

		let heading = NSStackView(views: [title, about])
		heading.orientation = .vertical
		heading.alignment = .leading
		heading.spacing = 4
		let stack = NSStackView(views: [heading, rights.row, alert.row, start.row, mac.row])
		alert.row.isHidden = !Permissions.hasCaptureAlert
		stack.orientation = .vertical
		stack.alignment = .leading
		stack.spacing = 18
		stack.edgeInsets = NSEdgeInsets(top: 22, left: 22, bottom: 24, right: 22)
		for row in stack.arrangedSubviews { row.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -44).isActive = true }
		stack.widthAnchor.constraint(equalToConstant: 580).isActive = true
		window.contentView = stack
		window.initialFirstResponder = codeField
	}

	func show() {
		// Removed at its server: the same one again, unless the person says another.
		if let server = (app?.serving == true ? app?.stop.settings : AttachSettings.load())?.server { addressField.stringValue = server }
		refresh()
		closeWhenDone = !done
		window.center()
		window.makeKeyAndOrderFront(nil)
		NSApp.activate()
		// Rights change in System Settings, not here: look again each second while the window is open.
		timer?.invalidate()
		timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
			MainActor.assumeIsolated { self?.refresh() }
		}
	}

	func windowWillClose(_ notification: Notification) {
		timer?.invalidate()
		timer = nil
	}

	/// What the window shows. All of it is read each time.
	struct Now {
		var missing: [String]
		var answered: Bool
		var mayAsk: Bool
		var starts: Bool
		var settings: AttachSettings?
		/// How the line stands; nil where another process holds it.
		var status: String?
		var stopped: Bool
		/// This Mac is added, and the server knows it still.
		var added: Bool { settings != nil && status?.hasSuffix(Attach.addAgain) != true }
	}

	var done = false

	func refresh() {
		let holds = app?.serving == true
		show(Now(
			missing: Permissions.missingPanes,
			answered: !Permissions.hasCaptureAlert || Permissions.captureAlertRaised,
			mayAsk: Permissions.Grant.screenRecording.granted,
			starts: Agent.starts,
			settings: holds ? app?.stop.settings : AttachSettings.load(),
			status: holds ? app?.attachStatus : nil,
			stopped: holds && app?.stop.stopped == true
		))
		if closeWhenDone && done && window.isVisible {
			// A moment with every part ticked, then the window goes: on a desktop an agent uses, it would cover the
			// windows it works in.
			closeWhenDone = false
			DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in self?.window.close() }
		}
	}

	/// Who can use this Mac. AgentRun's own server takes a run only from its person. Another one that names an owner may take
	/// one that another run started in their name; where nobody is named the question said that whoever runs it can.
	func who(_ now: Now) -> String {
		let server = now.added ? now.settings!.server : asked?.server ?? addressField.stringValue
		if AttachSettings.isOwn(server) { return "Only runs you start yourself can use it. " }
		return (now.added ? now.settings?.account : asked?.owner) == nil ? "" : "Only runs started in your name can use it. "
	}

	func show(_ now: Now) {
		done = now.missing.isEmpty && now.answered && now.starts && now.added
		about.stringValue = who(now) + "You can stop them at any time in the menu bar."
		let uses = zip(Permissions.panes.map(\.name), ["to click and type", "to see the screen"])
		rights.show(
			done: now.missing.isEmpty,
			state: now.missing.isEmpty ? "Allowed" : "Not yet",
			words: uses.filter { now.missing.contains($0.0) }.map { "\($0.0), \($0.1)." }.joined(separator: "\n"),
			button: !now.missing.isEmpty
		)
		alert.show(
			done: now.answered,
			state: now.answered ? "Answered" : "Not yet",
			words: now.answered ? "" : alertProblem ?? "macOS asks whether this program may see the screen directly. Answer it now, so that it doesn't interrupt an agent later.",
			button: !now.answered
		)
		alert.button.isEnabled = now.mayAsk
		start.show(
			done: now.starts,
			state: now.starts ? "On" : "Off",
			words: now.starts ? "" : startProblem ? "macOS didn't turn it on. Try again." : "Without this no agent reaches this Mac.",
			button: !now.starts
		)
		let whom = now.settings?.worksFor.split(separator: "\n").map(String.init) ?? []
		mac.title.stringValue = now.added ? "This Mac works for \(whom[0])" : "Add this Mac"
		let more = whom.dropFirst() + [now.status, "To remove it, open Settings, then Computers, in the console."].compactMap(\.self)
		mac.show(
			done: now.added,
			state: "",
			words: now.added ? more.joined(separator: "\n") : asked != nil ? "" : "In the console, open Settings, then Computers, and press Add a computer. Type the code here.",
			button: now.added && now.stopped
		)
		// Green says that all is well: not while it is stopped, has no line, or another process holds the line and this one
		// can't tell. How it stands is read before the rest.
		let well = !now.stopped && now.status == "Connected"
		mac.tick.contentTintColor = well ? .systemGreen : .secondaryLabelColor
		if now.added, let status = now.status {
			let words = NSMutableAttributedString(string: mac.words.stringValue, attributes: [.foregroundColor: NSColor.secondaryLabelColor, .font: NSFont.systemFont(ofSize: NSFont.systemFontSize)])
			words.addAttribute(.foregroundColor, value: NSColor.labelColor, range: (words.string as NSString).range(of: status, options: .backwards))
			mac.words.attributedStringValue = words
		}
		ask.isHidden = asked == nil || now.added
		entry.isHidden = asked != nil || now.added
		// Removed at the server: why the fields are here again.
		note.stringValue = waiting ?? (now.settings != nil && !now.added ? now.status : nil) ?? ""
		note.isHidden = note.stringValue.isEmpty || asked != nil || now.added
		window.contentView?.layoutSubtreeIfNeeded()
		if let size = window.contentView?.fittingSize, size.height != window.contentLayoutRect.height {
			// It grows and shrinks at its foot: what the person looks at stays where it is.
			let top = window.frame.maxY
			window.setContentSize(size)
			window.setFrameOrigin(NSPoint(x: window.frame.minX, y: top - window.frame.height))
		}
	}

	@objc func showGrants() {
		app?.showGrants()
	}

	@objc func raiseAlert() {
		Task {
			let why = await Permissions.raiseCaptureAlert()
			await MainActor.run {
				self.alertProblem = why.map { "macOS says: \($0)" }
				self.refresh()
			}
		}
	}

	@objc func turnOn() {
		startProblem = Agent.install() != nil
		refresh()
	}

	@objc func allowAgain() {
		if app?.stop.stopped == true { app?.toggleStop() }
	}

	/// The code's owner first. The agent asks and pairs, as for the command line: it owns the keychain, and dials once paired.
	@objc func pair() {
		let typed = PairParams(server: addressField.stringValue.trimmingCharacters(in: .whitespaces), code: codeField.stringValue)
		call(Control.owner, typed, "Asking whose code this is…") { (whose: PairOwner) in
			var next = typed
			next.owner = whose.owner
			self.ask(whose, next)
		}
	}

	func ask(_ whose: PairOwner, _ params: PairParams) {
		asked = params
		askWarning.stringValue = whose.warning ?? ""
		askWarning.isHidden = whose.warning == nil
		askQuestion.stringValue = whose.question
	}

	@objc func dontAdd() {
		asked = nil
		refresh()
	}

	@objc func add() {
		guard let params = asked else { return }
		asked = nil
		call(Control.pair, params, "Adding this Mac…") { (_: AttachSettings) in self.codeField.stringValue = "" }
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
				case .failure(let error): self.waiting = "Not added. \((error as? RPCError)?.message ?? error.localizedDescription)"
				}
				self.refresh()
			}
		}
	}
}
#endif
