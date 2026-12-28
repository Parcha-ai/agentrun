package ai.agentrun.phoned.fake;

import ai.agentrun.phoned.RpcError;
import ai.agentrun.phoned.device.AxNode;
import ai.agentrun.phoned.device.AxRefusal;
import ai.agentrun.phoned.device.Device;
import ai.agentrun.phoned.device.Rect;
import java.awt.Color;
import java.awt.Graphics2D;
import java.awt.image.BufferedImage;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import javax.imageio.IIOImage;
import javax.imageio.ImageIO;
import javax.imageio.ImageWriteParam;
import javax.imageio.ImageWriter;

/**
 * A scripted phone for the JVM: a launcher; Settings, whose list scrolls, whose "Network & internet" row opens the
 * Internet page and whose search entry opens a search field; and the ui fixture (the conformance suite's
 * ui-fixture.ts, as its Android app shows it); and Android's permission question, which an app may ask before it shows
 * (asksFirst). phoned's core runs over it in the unit tests, and FakeMain serves it on
 * stdio for the TypeScript side, the conformance suite and the live probe's dry run. Its clock is virtual in tests (a
 * sleep moves it on at once) and real under FakeMain; an app's delayed effects happen when the clock reaches them.
 */
public final class FakeDevice implements Device {
	public static final String SETTINGS = "com.android.settings";
	public static final String LAUNCHER = "com.google.android.apps.nexuslauncher";
	public static final String CHROME = "com.android.chrome";
	/** The app whose activity Settings' search page is, on a phone. */
	public static final String INTELLIGENCE = "com.android.settings.intelligence";
	/** The system app whose screen a permission question is, as a Google phone names it. */
	public static final String PERMISSIONS = "com.google.android.permissioncontroller";
	/** The ui fixture's app id, as the conformance suite names it (src/conformance/ui-fixture.ts). */
	public static final String FIXTURE = "ai.agentrun.uifixture";
	/** The fixture's window, in points (ui-fixture.ts size), and its delays (SAVED_MS, NEXT_MS, NEXT_ANIMATE_MS). */
	public static final int FIXTURE_WIDTH = 320;
	public static final int FIXTURE_HEIGHT = 320;
	public static final long SAVED_MS = 300;
	public static final long NEXT_MS = 200;
	public static final long NEXT_ANIMATE_MS = 300;
	/** How long the fixture's Code field keeps a value set into it before it takes it back (TAKES_BACK_MS). */
	public static final long TAKES_BACK_MS = 150;

	static final int HOME_WINDOW = 1;
	static final int SETTINGS_WINDOW = 10;
	static final int INTERNET_WINDOW = 11;
	static final int SEARCH_WINDOW = 12;
	static final int CHROME_WINDOW = 20;
	static final int FIXTURE_WINDOW = 30;
	static final int SECOND_WINDOW = 31;
	static final int PERMISSION_WINDOW = 40;

	/** Settings' rows, top to bottom: the list shows the first ten or so, and scrolls to the rest. */
	private static final String[][] ROWS = {
		{"Network & internet", "Mobile, Wi-Fi, hotspot"}, {"Connected devices", "Bluetooth, pairing"},
		{"Apps", "Assistant, recent apps, default apps"}, {"Notifications", "Notification history, conversations"},
		{"Battery", "100%"}, {"Storage", "34% used"}, {"Sound & vibration", "Volume, haptics, Do Not Disturb"},
		{"Display", "Dark theme, font size, brightness"}, {"Wallpaper & style", "Colors, themed icons"},
		{"Accessibility", "Display, interaction, audio"}, {"Security & privacy", "App security, device lock"},
		{"Location", "On"}, {"Safety & emergency", "Emergency SOS, medical info"},
		{"Passwords & accounts", "Saved passwords, autofill"}, {"System", "Languages, gestures, time, backup"},
	};
	private static final int ROW_HEIGHT = 200;
	private static final int LIST_TOP = 300;

	public int width = 1080;
	public int height = 2400;
	public double scale = 2.0;
	public final Map<String, Object> features = new LinkedHashMap<>();
	/** Every input and global action, in order, as words: "tap 540,800", "key 4/0", "global back". */
	public final List<String> log = Collections.synchronizedList(new ArrayList<>());
	/** The package whose secure window blanks every shot, or null. */
	public String secure;
	public long events;
	/** Frames each window presented since it was last asked. */
	public final Map<Integer, Integer> frames = new LinkedHashMap<>();
	/** The windows on the screen, the one in front first. */
	public final List<FakeWindow> windows = new ArrayList<>();
	public final List<App> apps = new ArrayList<>();
	/** Labels of packages that are not launcher apps (System UI), which apps.list does not list. */
	public final Map<String, String> systemLabels = new LinkedHashMap<>();
	public final boolean virtual;
	private long now;
	/** What an app does later, by when: run as the clock reaches it. */
	private final List<Later> later = new ArrayList<>();
	/**
	 * How long a launched app's window takes to reach the tree, as on a phone: its task is in front at once (apps.list
	 * names it), and its window shows this much later. 0 shows it at once.
	 */
	public long windowLagMs;
	/** The app launched whose window has not shown yet, or null. */
	private String starting;
	/**
	 * How long Settings' search page takes to show once its entry is pressed, as on a phone: the page is Settings
	 * Intelligence's activity, a process that starts cold, so that app is in front at once and its window reaches the
	 * tree this much later, Settings' own window still there, unchanged, until it does. 0 shows it at once.
	 */
	public long searchLagMs;
	/**
	 * How long a launched app's window takes to animate in once it shows, as on a phone: its elements start OPEN_SHIFT
	 * pixels low and move into place in steps over this long, a frame each. 0 shows them in place.
	 */
	public long openAnimationMs;
	static final int OPEN_SHIFT = 48;
	static final long OPEN_STEP_MS = 50;
	/**
	 * Where the accessibility service puts windows, against their elements: this many pixels lower, as a cloud phone
	 * reported (a window's bounds in another space from its elements, its screen and its input). 0 agrees.
	 */
	public int windowSkewY;
	/** How long the fixture's second page stays before the app returns to its home window on its own. 0 stays. */
	public long secondStaysMs;
	/** The app whose launch leaves a permission question in front, with no window of its own, or null. */
	public String asksFirst;

	public FakeNode list;
	public FakeNode network;
	public FakeNode wifi;
	public FakeNode search;
	/** The fixture's canvas: its state counts the taps that reached it. */
	public FakeNode canvas;
	/** The fixture's Code field: it takes back any value set into it TAKES_BACK_MS later. */
	public FakeNode code;
	/** Sets into the Code field so far: a take-back undoes only the newest, as the app's restarted timer does. */
	private int codeSets;

	public FakeDevice(boolean virtualClock) {
		this.virtual = virtualClock;
		features.put("ui.tree", Boolean.TRUE);
		features.put("input.inject", Boolean.TRUE);
		features.put("input.clipboard", Boolean.TRUE);
		apps.add(new App(SETTINGS, "Settings", "15"));
		apps.add(new App(CHROME, "Chrome", "130.0"));
		apps.add(new App(FIXTURE, "UI fixture", "1"));
		settings();
	}

	private static final class Later {
		final long at;
		final Runnable run;

		Later(long at, Runnable run) {
			this.at = at;
			this.run = run;
		}
	}

	/** One window as the scene shows it. */
	public static final class FakeWindow implements AxWindow {
		public final int id;
		public String type = "application";
		public String title;
		public Rect bounds;
		public boolean active = true;
		public FakeNode root;
		/** How far below its elements the accessibility service reports it (FakeDevice.windowSkewY). */
		int skewY;

		public FakeWindow(int id, String title, Rect bounds, FakeNode root) {
			this.id = id;
			this.title = title;
			this.bounds = bounds;
			this.root = root;
		}

		@Override
		public int id() {
			return id;
		}

		@Override
		public String type() {
			return type;
		}

		@Override
		public String title() {
			return title;
		}

		@Override
		public Rect bounds() {
			return skewY == 0 ? bounds : new Rect(bounds.left, bounds.top + skewY, bounds.right, bounds.bottom + skewY);
		}

		@Override
		public boolean active() {
			return active;
		}

		@Override
		public boolean focused() {
			return active;
		}

		@Override
		public AxNode root() {
			return root;
		}
	}

	/** Something on the screen changed: an event, and a frame in each window. */
	public synchronized void changed() {
		events += 3;
		for (FakeWindow w : windows) frames.merge(w.id, 2, Integer::sum);
	}

	/** Runs what is due by now, in order. */
	private synchronized void due() {
		long t = clock.now();
		for (;;) {
			Later next = null;
			for (Later l : later) if (l.at <= t && (next == null || l.at < next.at)) next = l;
			if (next == null) return;
			later.remove(next);
			next.run.run();
		}
	}

	/** Runs run once the clock is ms from now: what an app does later, on its own. A new page drops what is pending. */
	public synchronized void after(long ms, Runnable run) {
		later.add(new Later(clock.now() + ms, run));
	}

	/** One window in front, the rest gone: an app's page replaces the one before it. */
	private synchronized void show(int id, String title, Rect bounds, FakeNode root, String pkg) {
		for (FakeWindow w : windows) w.root.gone();
		windows.clear();
		later.clear();
		starting = null;
		root.pkg(pkg);
		FakeWindow w = new FakeWindow(id, title, bounds, root);
		w.skewY = windowSkewY;
		windows.add(w);
		changed();
	}

	/** The window in front animates in (openAnimationMs): its elements start low and step into place. */
	private synchronized void animateIn() {
		if (openAnimationMs <= 0 || windows.isEmpty()) return;
		FakeNode root = windows.get(0).root;
		long steps = Math.max(1, openAnimationMs / OPEN_STEP_MS);
		root.shift(OPEN_SHIFT);
		int moved = 0;
		for (long i = 1; i <= steps; i++) {
			int to = (int) (OPEN_SHIFT * i / steps);
			int by = to - moved;
			moved = to;
			after(i * OPEN_STEP_MS, () -> {
				root.shift(-by);
				changed();
			});
		}
	}

	private synchronized String front() {
		return windows.isEmpty() ? null : windows.get(0).root.pkg;
	}

	private synchronized int frontWindow() {
		return windows.isEmpty() ? -1 : windows.get(0).id;
	}

	private static FakeNode text(String words, int left, int top, int right, int bottom) {
		return FakeNode.of("android.widget.TextView").at(left, top, right, bottom).text(words);
	}

	/** The home screen: the launcher's icons, each opening its app. */
	public synchronized void home() {
		FakeNode root = FakeNode.of("android.widget.FrameLayout").at(0, 0, width, height);
		root.add(icon("Settings", SETTINGS, 120), icon("Chrome", CHROME, 400));
		show(HOME_WINDOW, "Home", new Rect(0, 0, width, height), root, LAUNCHER);
	}

	private FakeNode icon(String name, String app, int left) {
		FakeNode icon = FakeNode.of("android.widget.TextView").at(left, 1900, left + 220, 2160).text(name).tappable();
		icon.on(a -> {
			if (a.equals("ACTION_CLICK")) open(app);
		});
		return icon;
	}

	private static FakeNode row(String title, String summary, int top, Runnable click) {
		FakeNode row = FakeNode.of("android.widget.LinearLayout").at(0, top, 1080, top + ROW_HEIGHT).tappable();
		row.on(a -> {
			if (a.equals("ACTION_CLICK")) click.run();
		});
		FakeNode words = FakeNode.of("android.widget.RelativeLayout").at(160, top + 30, 900, top + 170);
		words.add(text(title, 160, top + 30, 900, top + 100).id("android:id/title"));
		if (summary != null) words.add(text(summary, 160, top + 100, 900, top + 170).id("android:id/summary"));
		row.add(FakeNode.of("android.widget.ImageView").at(40, top + 60, 120, top + 140), words);
		return row;
	}

	/** Settings' first page, in front, its list at the top. */
	public synchronized void settings() {
		list = FakeNode.of("androidx.recyclerview.widget.RecyclerView").at(0, LIST_TOP, 1080, height).id("com.android.settings:id/recycler_view");
		list.scrollable = true;
		list.on(a -> {
			if (a.equals("ACTION_SCROLL_FORWARD")) scrollList(height * 6 / 10);
			else if (a.equals("ACTION_SCROLL_BACKWARD")) scrollList(-height * 6 / 10);
		});
		search = text("Search settings", 40, 160, 1040, 280).id("com.android.settings:id/search_action_bar").tappable();
		search.on(a -> {
			if (a.equals("ACTION_CLICK")) openSearch();
		});
		for (int i = 0; i < ROWS.length; i++) {
			FakeNode row = row(ROWS[i][0], ROWS[i][1], LIST_TOP + i * ROW_HEIGHT, i == 0 ? this::internet : () -> {});
			if (i == 0) network = row;
			list.add(row);
		}
		FakeNode root = FakeNode.of("android.widget.FrameLayout").at(0, 0, 1080, height);
		root.add(FakeNode.of("android.widget.LinearLayout").at(0, 0, 1080, 0), search, list);
		show(SETTINGS_WINDOW, "Settings", new Rect(0, 0, 1080, height), root, SETTINGS);
		clip(list, list.bounds);
	}

	/** Moves the list's rows up by dy pixels (down when below 0), as far as they go; true when they moved. */
	private synchronized boolean scrollList(int dy) {
		if (list == null || !list.alive || list.children.isEmpty()) return false;
		int top = list.children.get(0).bounds.top;
		int bottom = list.children.get(list.children.size() - 1).bounds.bottom;
		int most = Math.max(0, bottom - list.bounds.bottom);
		int scrolled = list.bounds.top - top;
		int to = Math.max(0, Math.min(most, scrolled + dy));
		if (to == scrolled) return false;
		for (FakeNode row : list.children) shift(row, scrolled - to);
		clip(list, list.bounds);
		changed();
		return true;
	}

	private static void shift(FakeNode n, int dy) {
		n.bounds = new Rect(n.bounds.left, n.bounds.top + dy, n.bounds.right, n.bounds.bottom + dy);
		for (FakeNode c : n.children) shift(c, dy);
	}

	/** Under a list, what shows inside it is visible to the user, and what scrolled out is not. */
	private static void clip(FakeNode n, Rect area) {
		for (FakeNode c : n.children) {
			c.visible = c.bounds.top < area.bottom && c.bounds.bottom > area.top;
			clip(c, area);
		}
	}

	/** The Internet page: a Wi-Fi row with its own switch, and a text field. */
	public synchronized void internet() {
		wifi = FakeNode.of("android.widget.Switch").at(900, 360, 1040, 440).id("android:id/switch_widget");
		wifi.checkable = true;
		wifi.clickable = true;
		wifi.checked = true;
		FakeNode row = FakeNode.of("android.widget.LinearLayout").at(0, 300, 1080, 500).tappable();
		row.add(text("Wi-Fi", 160, 330, 800, 400), text("Home network", 160, 400, 800, 470), wifi);
		FakeNode field = FakeNode.of("android.widget.EditText").at(40, 600, 1040, 720).id("com.android.settings:id/name");
		field.editable = true;
		field.hint = "Network name";
		FakeNode secret = FakeNode.of("android.widget.EditText").at(40, 760, 1040, 880).id("com.android.settings:id/password");
		secret.editable = true;
		secret.password = true;
		secret.text = "hunter2";
		secret.hint = "Password";
		FakeNode root = FakeNode.of("android.widget.FrameLayout").at(0, 0, 1080, height);
		// Its title is the row's that opened it, as a live Settings page's toolbar says it.
		root.add(text("Network & internet", 40, 20, 1040, 110), text("Internet", 40, 120, 1040, 240), row, field, secret);
		show(INTERNET_WINDOW, "Internet", new Rect(0, 0, 1080, height), root, SETTINGS);
	}

	/** Settings' search entry pressed: its page shows searchLagMs later, its app in front from now. */
	private synchronized void openSearch() {
		if (searchLagMs <= 0) {
			searchPage();
			return;
		}
		starting = INTELLIGENCE;
		after(searchLagMs, this::searchPage);
	}

	/**
	 * Settings' search, Settings Intelligence's page: a SearchView whose field has the focus, so what is typed goes into
	 * it, and a press on the field changes nothing.
	 */
	public synchronized void searchPage() {
		FakeNode field = FakeNode.of("android.widget.AutoCompleteTextView").at(160, 160, 1000, 280).id("com.android.settings.intelligence:id/search_src_text");
		field.editable = true;
		field.clickable = true;
		field.focused = true;
		field.hint = "Search settings";
		FakeNode view = FakeNode.of("android.widget.SearchView").at(40, 160, 1040, 280).id("com.android.settings.intelligence:id/search_view");
		view.add(field);
		FakeNode root = FakeNode.of("android.widget.FrameLayout").at(0, 0, 1080, height);
		root.add(view);
		show(SEARCH_WINDOW, "Settings Suggestions", new Rect(0, 0, 1080, height), root, INTELLIGENCE);
	}

	/** Chrome's window: a page with its address. */
	public synchronized void chrome(String url) {
		FakeNode root = FakeNode.of("android.widget.FrameLayout").at(0, 0, 1080, height);
		FakeNode bar = FakeNode.of("android.widget.EditText").at(40, 120, 1040, 240).id("com.android.chrome:id/url_bar");
		bar.editable = true;
		bar.text = url == null ? "" : url;
		root.add(bar);
		show(CHROME_WINDOW, "Chrome", new Rect(0, 0, 1080, height), root, CHROME);
	}

	/** Android's permission question, in front of an app that shows no window until it is answered. */
	public synchronized void permission() {
		FakeNode root = FakeNode.of("android.widget.FrameLayout").at(0, 0, 1080, height);
		root.add(text("Allow the app to send you notifications?", 80, 900, 1000, 1100),
				text("Allow", 80, 1200, 1000, 1320).id(PERMISSIONS + ":id/permission_allow_button").tappable(),
				text("Don\u2019t allow", 80, 1360, 1000, 1480).id(PERMISSIONS + ":id/permission_deny_button").tappable());
		show(PERMISSION_WINDOW, null, new Rect(0, 0, 1080, height), root, PERMISSIONS);
	}

	// --- the ui fixture -------------------------------------------------------------------------------------------

	/** The fixture's window on the screen, in pixels: a dialog of FIXTURE_WIDTH by FIXTURE_HEIGHT points, centred. */
	private Rect fixtureBounds() {
		int w = (int) Math.round(FIXTURE_WIDTH * scale);
		int h = (int) Math.round(FIXTURE_HEIGHT * scale);
		int left = (width - w) / 2;
		int top = (height - h) / 2;
		return new Rect(left, top, left + w, top + h);
	}

	/** An element of the fixture at window points (x, y, w, h), as screen pixels. */
	private FakeNode at(FakeNode n, int x, int y, int w, int h) {
		Rect b = fixtureBounds();
		return n.at(b.left + (int) Math.round(x * scale), b.top + (int) Math.round(y * scale), b.left + (int) Math.round((x + w) * scale), b.top + (int) Math.round((y + h) * scale));
	}

	private static String fixtureId(String id) {
		return FIXTURE + ":id/" + id;
	}

	private FakeNode button(String words, String id, int x, int y, Runnable click) {
		FakeNode b = at(FakeNode.of("android.widget.Button"), x, y, 80, 28).text(words).id(fixtureId(id)).tappable();
		b.on(a -> {
			if (a.equals("ACTION_CLICK")) click.run();
		});
		return b;
	}

	private FakeNode heading(String words) {
		FakeNode h = at(FakeNode.of("android.widget.TextView"), 16, 16, 300, 24).text(words);
		h.heading = true;
		return h;
	}

	/**
	 * The fixture's home window: a heading, the Name field, the Code field (which takes back what is set into it), the
	 * Wi-Fi switch (a row the app marks a Switch, its two texts its name and its secondary text), Save, Next, and the
	 * Canvas, which no accessibility action reaches: its state is the number of taps that reached it. No New window: a
	 * phone app has one window.
	 */
	public synchronized void fixture() {
		FakeNode name = at(FakeNode.of("android.widget.EditText"), 16, 56, 200, 28).id(fixtureId("name"));
		name.editable = true;
		name.hint = "Name";
		FakeNode field = at(FakeNode.of("android.widget.EditText"), 228, 56, 76, 28).id(fixtureId("code"));
		field.editable = true;
		field.hint = "Code";
		field.on(a -> {
			if (a.equals("ACTION_SET_TEXT")) takeBack(field);
		});
		code = field;
		FakeNode wifiRow = at(FakeNode.of("android.widget.Switch"), 16, 96, 60, 28).id(fixtureId("wifi")).tappable();
		wifiRow.checkable = true;
		wifiRow.add(at(text("Wi-Fi", 0, 0, 0, 0), 16, 96, 60, 14), at(text("Networks nearby", 0, 0, 0, 0), 16, 110, 60, 14));
		FakeNode root = at(FakeNode.of("android.widget.FrameLayout"), 0, 0, FIXTURE_WIDTH, FIXTURE_HEIGHT);
		FakeNode save = button("Save", "save", 16, 136, () -> after(SAVED_MS, this::saved));
		FakeNode next = button("Next", "next", 112, 136, () -> after(NEXT_MS, this::second));
		canvas = at(FakeNode.of("android.widget.ImageView"), 16, 180, 200, 100).desc("Canvas").id(fixtureId("canvas"));
		canvas.state = "0";
		canvas.counts = true;
		root.add(heading("UI fixture"), name, field, wifiRow, save, next, canvas);
		show(FIXTURE_WINDOW, "UI fixture", fixtureBounds(), root, FIXTURE);
	}

	/** The Code field's refusal: TAKES_BACK_MS after the newest value went in, it is empty again. */
	private synchronized void takeBack(FakeNode field) {
		int set = ++codeSets;
		after(TAKES_BACK_MS, () -> {
			if (set != codeSets || !field.alive || field.text == null || field.text.isEmpty()) return;
			field.text = null;
			changed();
		});
	}

	/** Save's effect: the text Saved beside it, on the same window. */
	private synchronized void saved() {
		if (frontWindow() != FIXTURE_WINDOW) return;
		FakeNode note = at(text("Saved", 0, 0, 0, 0), 208, 136, 80, 28);
		note.pkg = FIXTURE;
		windows.get(0).root.add(note);
		changed();
	}

	/** Next's effect: the second page, drawn through a transition of NEXT_ANIMATE_MS (frames, nothing else). */
	private synchronized void second() {
		FakeNode root = at(FakeNode.of("android.widget.FrameLayout"), 0, 0, FIXTURE_WIDTH, FIXTURE_HEIGHT);
		root.add(heading("Second page"), button("Back", "back", 16, 56, this::fixture));
		show(SECOND_WINDOW, "Second page", fixtureBounds(), root, FIXTURE);
		for (long t = 50; t <= NEXT_ANIMATE_MS; t += 50) after(t, this::changed);
		if (secondStaysMs > 0) after(secondStaysMs, this::fixture);
	}

	// --- navigation -----------------------------------------------------------------------------------------------

	/** An app's first window, in front, fresh. */
	private synchronized void open(String app) {
		if (app.equals(SETTINGS)) settings();
		else if (app.equals(FIXTURE)) fixture();
		else if (app.equals(CHROME)) chrome(null);
		else changed();
	}

	/** Back: a page returns to the one that opened it, and an app's first page to the home screen. */
	synchronized void back() {
		switch (frontWindow()) {
			case INTERNET_WINDOW:
			case SEARCH_WINDOW:
				settings();
				break;
			case SECOND_WINDOW:
				fixture();
				break;
			case HOME_WINDOW:
				changed();
				break;
			default:
				home();
		}
	}

	/** A tap at a pixel: the deepest live, visible element there that takes one, as the app would take it. */
	synchronized void tap(int x, int y) {
		for (FakeWindow w : new ArrayList<>(windows)) {
			FakeNode hit = deepest(w.root, x, y);
			if (hit == null) continue;
			if (hit.counts) {
				hit.state = String.valueOf(Integer.parseInt(hit.state == null ? "0" : hit.state) + 1);
				changed();
			} else if (hit.editable) {
				unfocus(w.root);
				hit.focused = true;
				changed();
			} else {
				hit.perform("ACTION_CLICK", null);
			}
			return;
		}
	}

	private static void unfocus(FakeNode n) {
		n.focused = false;
		for (FakeNode c : n.children) unfocus(c);
	}

	private static FakeNode deepest(FakeNode n, int x, int y) {
		if (n == null || !n.alive || !n.visible || !n.bounds.contains(x, y)) return null;
		for (int i = n.children.size() - 1; i >= 0; i--) {
			FakeNode hit = deepest(n.children.get(i), x, y);
			if (hit != null) return hit;
		}
		return n.clickable || n.counts || n.editable ? n : null;
	}

	/** A finger's path: one that starts in Settings' list and moves up or down scrolls it by as much. */
	private synchronized void swipe(int[][] points) {
		int[] from = points[0];
		int[] to = points[points.length - 1];
		if (list != null && list.alive && frontWindow() == SETTINGS_WINDOW && list.bounds.contains(from[0], from[1]) && scrollList(from[1] - to[1])) return;
		changed();
	}

	private synchronized FakeNode focusedField() {
		for (FakeWindow w : windows) {
			FakeNode f = focused(w.root);
			if (f != null) return f;
		}
		return null;
	}

	private static FakeNode focused(FakeNode n) {
		if (n.editable && n.focused && n.alive) return n;
		for (FakeNode c : n.children) {
			FakeNode f = focused(c);
			if (f != null) return f;
		}
		return null;
	}

	@Override
	public Facts facts() {
		return new Facts("15", 35, "Pixel 9", "Google", "arm64-v8a");
	}

	@Override
	public Display display() {
		return new Display(width, height, scale, 0);
	}

	@Override
	public Map<String, Object> features() {
		return features;
	}

	@Override
	public Accessibility accessibility() {
		if (!Boolean.TRUE.equals(features.get("ui.tree"))) throw RpcError.unsupported("the accessibility tree is not reachable: " + features.get("ui.tree"));
		register();
		return a11y;
	}

	/**
	 * The phone's one UiAutomation registration, as a file every phoned on this phone shares (FakeMain's
	 * phoned.fake.phone): created on the first ui call, as Ax connects, and refused while another holds it. Null: no
	 * registration is kept, as in the unit tests.
	 */
	public Path axHolder;

	private boolean registered;

	private synchronized void register() {
		if (axHolder == null || registered) return;
		try {
			Files.write(axHolder, String.valueOf(ProcessHandle.current().pid()).getBytes(StandardCharsets.UTF_8), StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE);
			registered = true;
		} catch (FileAlreadyExistsException e) {
			// The system's own words when another UiAutomation is connected (UiAutomationManager).
			throw AxRefusal.of(new IllegalStateException("UiAutomationService android.accessibilityservice.IAccessibilityServiceClient$Stub$Proxy@1 already registered!"));
		} catch (IOException e) {
			throw AxRefusal.of(e);
		}
	}

	/** Lets go of the phone's UiAutomation registration, as Ax.close does. Safe to call twice. */
	public synchronized void close() {
		if (!registered) return;
		registered = false;
		try {
			Files.deleteIfExists(axHolder);
		} catch (IOException e) {
			// The registration file is the test's; a stuck one shows as the next phoned's refusal.
		}
	}

	private final Accessibility a11y = new Accessibility() {
		@Override
		public List<AxWindow> windows() {
			synchronized (FakeDevice.this) {
				due();
				return new ArrayList<>(windows);
			}
		}

		@Override
		public long events() {
			synchronized (FakeDevice.this) {
				due();
				return events;
			}
		}

		@Override
		public int framesSince(int windowId) {
			synchronized (FakeDevice.this) {
				due();
				Integer n = frames.remove(windowId);
				return n == null ? 0 : n;
			}
		}

		@Override
		public boolean global(String nav) {
			log.add("global " + nav);
			if (nav.equals("back")) back();
			else if (nav.equals("home")) home();
			else changed();
			return true;
		}
	};

	@Override
	public Input input() {
		return input;
	}

	private final Input input = new Input() {
		@Override
		public void touch(int[][] points, long ms) {
			StringBuilder s = new StringBuilder(points.length == 1 ? "tap " : "touch ");
			for (int i = 0; i < points.length; i++) s.append(i > 0 ? ";" : "").append(points[i][0]).append(',').append(points[i][1]);
			if (points.length > 1) s.append(' ').append(ms).append("ms");
			log.add(s.toString());
			if (points.length == 1) tap(points[0][0], points[0][1]);
			else swipe(points);
		}

		@Override
		public void pinch(int[][] from, int[][] to, long ms) {
			log.add("pinch " + from[0][0] + "," + from[0][1] + "+" + from[1][0] + "," + from[1][1] + " to " + to[0][0] + "," + to[0][1] + "+" + to[1][0] + "," + to[1][1] + " " + ms + "ms");
		}

		@Override
		public void key(int keyCode, int meta) {
			log.add("key " + keyCode + "/" + meta);
			if (keyCode == 4) back();
			else if (keyCode == 3) home();
		}

		@Override
		public void keyDown(int keyCode, int meta) {
			log.add("down " + keyCode + "/" + meta);
		}

		@Override
		public void keyUp(int keyCode, int meta) {
			log.add("up " + keyCode + "/" + meta);
		}

		@Override
		public boolean typeKeys(String text) {
			log.add("keys " + text);
			typed(text);
			return true;
		}

		@Override
		public void paste(String text) {
			log.add("paste " + text);
			typed(text);
		}

		private void typed(String text) {
			synchronized (FakeDevice.this) {
				FakeNode f = focusedField();
				if (f != null) f.text = (f.text == null ? "" : f.text) + text;
				if (f != null && f == code) takeBack(f);
				changed();
			}
		}
	};

	/** How often the screen was read, and how many of those reads were encoded: what a watch costs the phone. */
	public volatile int screenReads;
	public volatile int encodes;
	/** The pixels the last watchShot read, as the scene draws them: its shade and size. */
	private String lastWatched;
	/** Run as a watchShot has read the screen: a test's cancel at that moment. */
	public volatile Runnable afterWatchRead;

	@Override
	public Screen screen() {
		return new Screen() {
			@Override
			public Shot shot(Rect crop, int maxEdge, String format, int quality) {
				screenReads++;
				return frame(crop, maxEdge, format, quality, shade());
			}

			@Override
			public Shot watchShot(int maxEdge, int quality, boolean skipUnchanged) {
				screenReads++;
				int shade = shade();
				String pixels = secure != null ? null : shade + "|" + width + "x" + height;
				boolean same = pixels != null && pixels.equals(lastWatched);
				lastWatched = pixels;
				Runnable after = afterWatchRead;
				if (after != null) after.run();
				if (skipUnchanged && same) return null;
				return frame(null, maxEdge, "jpeg", quality, shade);
			}

			@Override
			public void forgetWatched() {
				lastWatched = null;
			}
		};
	}

	private Shot frame(Rect crop, int maxEdge, String format, int quality, int shade) {
		if (secure != null) return new Shot(new byte[0], 0, 0, secure);
		Rect r = crop == null ? new Rect(0, 0, width, height) : crop;
		int w = r.width();
		int h = r.height();
		if (maxEdge > 0 && Math.max(w, h) > maxEdge) {
			double f = (double) maxEdge / Math.max(w, h);
			w = Math.max(1, (int) Math.round(w * f));
			h = Math.max(1, (int) Math.round(h * f));
		}
		encodes++;
		return new Shot(encode(w, h, format, quality, shade), w, h, null);
	}

	/** The scene's shade: the front window's id, so a change of page changes the pixels. */
	private synchronized int shade() {
		return windows.isEmpty() ? 0 : (windows.get(0).id * 37) % 200;
	}

	/** A frame of the scene in its shade. */
	private static byte[] encode(int w, int h, String format, int quality, int shade) {
		BufferedImage image = new BufferedImage(w, h, BufferedImage.TYPE_INT_RGB);
		Graphics2D g = image.createGraphics();
		g.setColor(new Color(shade, 120, 200 - shade));
		g.fillRect(0, 0, w, h);
		g.dispose();
		ByteArrayOutputStream out = new ByteArrayOutputStream();
		try {
			if (format.equals("png")) {
				ImageIO.write(image, "png", out);
			} else {
				ImageWriter writer = ImageIO.getImageWritersByFormatName("jpeg").next();
				ImageWriteParam param = writer.getDefaultWriteParam();
				param.setCompressionMode(ImageWriteParam.MODE_EXPLICIT);
				param.setCompressionQuality(quality / 100f);
				writer.setOutput(ImageIO.createImageOutputStream(out));
				writer.write(null, new IIOImage(image, null, null), param);
				writer.dispose();
			}
		} catch (IOException e) {
			throw new IllegalStateException(e);
		}
		return out.toByteArray();
	}

	@Override
	public Apps apps() {
		return new Apps() {
			@Override
			public List<App> list() {
				return apps;
			}

			@Override
			public String foreground() {
				synchronized (FakeDevice.this) {
					due();
					return starting != null ? starting : front();
				}
			}

			@Override
			public void launch(String id, String url) {
				log.add("launch " + id + (url == null ? "" : " " + url));
				if (apps.stream().noneMatch(a -> a.id.equals(id))) throw RpcError.notFound("the app (" + id + ") is not installed on this phone");
				Runnable opens = () -> {
					if (id.equals(asksFirst)) permission();
					else if (id.equals(CHROME)) chrome(url);
					else open(id);
					animateIn();
				};
				synchronized (FakeDevice.this) {
					if (windowLagMs <= 0) {
						opens.run();
						return;
					}
					// What the app in front was about to do goes with it; the launched app is in front, its window not yet.
					later.clear();
					starting = id;
					after(windowLagMs, () -> {
						starting = null;
						opens.run();
					});
				}
			}

			@Override
			public String label(String id) {
				for (App a : apps) if (a.id.equals(id)) return a.name;
				return systemLabels.get(id);
			}

			@Override
			public void terminate(String id) {
				log.add("terminate " + id);
				synchronized (FakeDevice.this) {
					if (id.equals(starting)) {
						starting = null;
						later.clear();
					}
					// Its windows go, and with them what it was about to do: the home screen shows where it was.
					for (Iterator<FakeWindow> it = windows.iterator(); it.hasNext();) {
						FakeWindow w = it.next();
						if (!id.equals(w.root.pkg)) continue;
						w.root.gone();
						it.remove();
					}
					if (windows.isEmpty()) home();
				}
			}
		};
	}

	@Override
	public Clock clock() {
		return clock;
	}

	private final Clock clock = new Clock() {
		@Override
		public long now() {
			if (!virtual) return System.nanoTime() / 1_000_000;
			synchronized (FakeDevice.this) {
				return now;
			}
		}

		@Override
		public void sleep(long ms) throws InterruptedException {
			if (!virtual) {
				if (ms > 0) Thread.sleep(ms);
				return;
			}
			if (Thread.interrupted()) throw new InterruptedException();
			synchronized (FakeDevice.this) {
				now += Math.max(ms, 0);
			}
		}
	};
}
