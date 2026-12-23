// The agents' tools, as two MCP servers: `backlog` moves tickets and is the main agent's alone, `timeline` is
// everybody's. Each tool has a description, its input as JSON Schema, and what it does.
import { randomUUID } from "node:crypto";
import { checkPath, keep } from "./media.mjs";

const text = (description) => ({ type: "string", description });

const input = (properties = {}, required = Object.keys(properties)) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const tickets = {
  type: "array",
  items: { type: "string" },
  description: "Ticket numbers. Leave out for all of them.",
};

/** The main agent's tools. */
export function backlogTools(board) {
  return {
    board: {
      description: "Where every ticket is and the last thing its agent said.",
      input: input(),
      run: () => {
        const cards = board.view().cards.map(({ id, title, agent, who, column, says }) => {
          return { id, title, agent, handle: `@${who.handle}`, column, says };
        });
        return JSON.stringify(cards);
      },
    },
    start: {
      description: "Put agents to work on tickets in the backlog. A paused one carries on where it was.",
      input: input({ tickets }, []),
      run: (args) => board.start(args.tickets),
    },
    pause: {
      description: "Stop agents and move their tickets back to the backlog. Their work is kept.",
      input: input({ tickets }, []),
      run: (args) => board.pause(args.tickets),
    },
    cancel: {
      description: "Cancel tickets for good and end their agents. Merged work stays.",
      input: input({ tickets }, []),
      run: (args) => board.cancel(args.tickets),
    },
    message: {
      description:
        "Say something to the agent on a ticket: the person's answer to its question, a correction, " +
        "or a review comment that sends its fix back.",
      input: input({ ticket: text("Its number."), text: text("What you say.") }),
      run: (args) => board.message(args.ticket, args.text, "Main agent"),
    },
    review: {
      description: "Read a ticket in review: what it asks for, its pull request and the whole change.",
      input: input({ ticket: text("Its number.") }),
      run: (args) => board.review(args.ticket),
    },
    approve: {
      description: "Approve the pull request of a ticket in review. It is merged now, or once it has passed with the latest main.",
      input: input({
        ticket: text("Its number."),
        comment: text("What you checked in the change, in one or two sentences. It goes on the pull request."),
      }),
      run: (args) => board.approve(args.ticket, "Main agent", args.comment),
    },
  };
}

/** Everybody's tools. Each is run with its input and the ID of who asks. */
export function timelineTools({ timeline, board, agentrun, mediaDir }) {
  return {
    tweet: {
      description: "Post on the team's timeline. A teammate you mention as @handle gets it, and can answer.",
      input: input(
        {
          text: text("What you say, 280 characters at most. A link goes in the text."),
          file: text("An image or a short mp4 in your workspace, such as the path web_save answered."),
          reply_to: text("The post you answer, such as p12."),
        },
        ["text"],
      ),
      run: async (args, by) => {
        let media;
        if (args.file) {
          checkPath(args.file);
          const run = by === "lead" ? board.lead.run : board.find(by).run;
          const bytes = await agentrun.file(run, args.file);
          if (!bytes) throw new Error(`there is no ${args.file} in your workspace`);
          media = await keep(mediaDir, randomUUID(), args.file, bytes);
        }
        const post = timeline.post(by, { text: args.text, media, replyTo: args.reply_to });
        return `Posted as ${post.id}. The latest on the timeline:\n${timeline.read(6)}`;
      },
    },
    vote: {
      description: "Vote in a teammate's poll. The person decides, so your vote is advice.",
      input: input({
        post: text("The poll, such as p7."),
        option: { type: "integer", minimum: 1, description: "The number of the option." },
      }),
      run: (args, by) => {
        timeline.vote(by, args.post, args.option);
        return "Voted.";
      },
    },
    timeline: {
      description: "Read the latest posts of the team.",
      input: input(),
      run: () => timeline.read(),
    },
    like: {
      description: "Like a teammate's post.",
      input: input({ post: text("The post, such as p12.") }),
      run: (args, by) => {
        timeline.like(by, args.post);
        return "Liked.";
      },
    },
  };
}

/** Answers one MCP request (JSON-RPC over Streamable HTTP, without a session). */
export async function answerMcp(tools, by, { id, method, params }) {
  const answer = (result) => ({ jsonrpc: "2.0", id, result });
  if (method === "initialize") {
    return answer({
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "rex-backlog", version: "1.0.0" },
    });
  }
  if (method === "ping") return answer({});
  if (method === "tools/list") {
    const list = Object.entries(tools).map(([name, { description, input }]) => {
      return { name, description, inputSchema: input };
    });
    return answer({ tools: list });
  }
  if (method === "tools/call" && Object.hasOwn(tools, params?.name)) {
    try {
      const said = await tools[params.name].run(params.arguments ?? {}, by);
      return answer({ content: [{ type: "text", text: said }] });
    } catch (error) {
      return answer({ content: [{ type: "text", text: error.message }], isError: true });
    }
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: `no such method: ${method}` } };
}
