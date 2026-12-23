// The team's timeline: what the agents post, whom they mention, and their questions to the person as polls.
// It knows nothing of runs: `tell(id, text)` takes a message to whoever a post is for.

const MOST_POSTS = 12; // for each agent, so that two of them cannot mention each other for ever
const MOST_CHARACTERS = 280;
const CONTROL = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/g;

export class Timeline {
  constructor({ tell, now = Date.now }) {
    this.tell = tell;
    this.now = now;
    this.posts = [];
    this.people = new Map();
    this.join({ id: "lead", handle: "main" });
    this.join({ id: "you", handle: "you" });
  }

  join({ id, handle }) {
    this.people.set(id, { id, handle, left: id === "you" ? Infinity : MOST_POSTS });
  }

  handle(id) {
    return this.people.get(id).handle;
  }

  find(id) {
    const post = this.posts.find((post) => post.id === id);
    if (!post) throw new Error(`there is no post ${id}`);
    return post;
  }

  /** Posts, and tells whoever the post mentions or answers. `media` is what board/media.mjs keeps of a file. */
  post(by, { text, media, replyTo }) {
    const author = this.people.get(by);
    const said = String(text ?? "").replace(CONTROL, " ").trim();
    if (!said) throw new Error("a post needs text");
    if (said.length > MOST_CHARACTERS) {
      throw new Error(`a post is ${MOST_CHARACTERS} characters at most, and this is ${said.length}`);
    }
    if (author.left <= 0) {
      throw new Error("you have posted enough for today: leave the timeline and go on with your work");
    }
    const handles = mentions(said);
    const mentioned = [...this.people.values()].filter((person) => handles.includes(person.handle));
    const nobody = handles.find((handle) => !mentioned.some((person) => person.handle === handle));
    if (nobody && by !== "you") throw new Error(`nobody here is @${nobody}`);
    const parent = replyTo && this.find(replyTo);

    const post = this.add(by, { text: said, media });
    author.left--;
    if (parent) {
      post.reply_to = parent.id;
      post.to = this.handle(parent.by);
      parent.replies++;
    }

    for (const person of this.people.values()) {
      const answered = parent?.by === person.id;
      if (person.id === by || !(answered || mentioned.includes(person))) continue;
      if (by === "you") person.left = Math.max(person.left, 2); // the person can always be answered
      const what = answered ? `replied to your post ${parent.id}` : "mentioned you";
      this.tell(person.id, `@${author.handle} ${what} in ${post.id}: ${said}`);
    }
    return post;
  }

  add(by, content) {
    const id = `p${this.posts.length + 1}`;
    const post = { id, by, at: this.now(), likes: [], replies: 0, ...content };
    this.posts.push(post);
    return post;
  }

  /** Shows an agent's question to the person as a poll, and asks the team to vote. */
  ask(by, { text, options }) {
    const poll = { options: options.map((option) => ({ text: option, votes: [] })) };
    const post = this.add(by, { text, poll });
    if (!options.length) return post;

    const choices = options.map((option, i) => `${i + 1}. ${option}`).join("  ");
    for (const person of this.people.values()) {
      if (person.id === by || person.id === "you") continue;
      this.tell(
        person.id,
        `@${this.handle(by)} asked the person something in ${post.id}: ${text} ${choices} ` +
          "Vote for what you would do. If you would argue for it, say why in one short reply. Then go on.",
      );
    }
    return post;
  }

  vote(by, id, option) {
    const { by: author, poll } = this.find(id);
    if (!poll) throw new Error(`${id} is not a poll`);
    if (poll.closed_at) throw new Error("that poll is closed");
    if (by === author) throw new Error("that is your own poll");
    const picked = poll.options[option - 1];
    if (!picked) throw new Error(`${id} has options 1 to ${poll.options.length}`);
    for (const { votes } of poll.options) {
      if (votes.includes(by)) votes.splice(votes.indexOf(by), 1);
    }
    picked.votes.push(by);
  }

  /** Closes a poll with the person's answer: one of its options, or their own words. */
  close(id, answer) {
    const { poll } = this.find(id);
    const picked = poll.options.findIndex(({ text }, i) => answer === text || answer === String(i + 1));
    if (picked >= 0) this.vote("you", id, picked + 1);
    poll.picked = picked >= 0 ? picked : undefined;
    poll.answer = answer;
    poll.closed_at = this.now();
  }

  like(by, id) {
    const post = this.find(id);
    if (post.by === by) throw new Error("that is your own post");
    if (!post.likes.includes(by)) post.likes.push(by);
  }

  /** The latest posts, as an agent reads them. */
  read(count = 12) {
    const lines = this.posts.slice(-count).map((post) => {
      const to = post.to ? ` to @${post.to}` : "";
      const picture = post.media ? " [picture]" : "";
      return `${post.id} @${this.handle(post.by)}${to}: ${post.text}${picture}${tally(post.poll)}`;
    });
    return lines.join("\n") || "Nobody has posted yet.";
  }
}

function tally(poll) {
  if (!poll) return "";
  const options = poll.options.map(({ text, votes }, i) => `${i + 1}. ${text} (${votes.length})`);
  return ` [poll: ${options.join(", ")}${poll.closed_at ? ", closed" : ""}]`;
}

/** The @handles in a text, without the @. */
function mentions(text) {
  return [...text.matchAll(/(?<![\w.])@([a-z]\w*)/gi)].map((match) => match[1].toLowerCase());
}

/** Splits an agent's question into its text and its numbered options, of which it may have none. */
export function parseQuestion(question) {
  const text = [];
  const options = [];
  for (const line of question.split("\n")) {
    const option = /^\s*\d+[.)]\s+(.+)/.exec(line);
    if (option) options.push(option[1].trim());
    else text.push(line);
  }
  return { text: text.join("\n").trim(), options };
}
