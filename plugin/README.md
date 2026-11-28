# juggler plugin

A skill that teaches Claude to work with juggler, a command-line tool that routes Claude Code
sessions across several Claude subscriptions by live usage. With it, Claude can tell you how much
each account has left this week, start headless sessions on the account with the most room, and
record a usage limit when a session runs into one.

The skill calls the `juggler` command, so juggler itself must be installed and set up first. See
the installation and setup instructions in the
[juggler README](https://github.com/rollhome/juggler#readme).

Install the plugin in Claude Code:

```
/plugin install juggler --marketplace rollhome/juggler
```

juggler is an independent project by Rollhome AS, not affiliated with Anthropic.
