# ADR-0187: A refused packet read says whose fault it is

## Status
Accepted (2026-12-26). Closes loom#508. Amends the reader of
[ADR-0022](ADR-0022-engine-observed-standalone-read-coverage.md): the command is shorter and its refusals are typed.
What counts as read is unchanged.

## Context
A reviewer reads its Context Packet page by page, and types the reader command anew for every page. The command was about
600 characters: two paths, the request, the digest twice, the role and the Skill. In a live review on Pi, four of five
reviewers mistyped it at least once.

Every refusal printed the same text, which named the packet, the identity and the page together. The task added that a failed
command means the context is unavailable. So a reviewer that had lost two characters of a digest reported a readable packet as
unavailable, or answered with no findings. The read obligation caught both, at the price of a second attempt each.

## Options Considered
1. **Only print a better error.** The command stays as easy to mistype.
2. **Print several pages for each call.** Fewer copies, but a page is sized to the harness's output limit.
3. **Let a command name its packet by a short alias.** The alias needs a place that maps it, which an agent's shell could
   change.
4. **Name the packet by path alone, and say whose fault a refusal is (chosen).**

## Decision
1. **The issued command names one thing: the packet's path.** A Run Directory stores a packet under its own digest, and that
   digest covers the packet's request, role and Skill. The reader takes the expected digest from the file name and refuses a
   packet that does not prove it. A successor's command still carries `--purpose standalone-successor`, because a decoder is
   never guessed. The whole-section command loses its `--digest` in the same way.
2. **A command issued earlier still works.** It names the request, digest, role and Skill as well, and each must agree.
3. **A refusal carries one fault.** `command`: the copied part is wrong, so copy it again. The refusal names the first part of
   the path that does not exist, the word a stray space split off, or the digest that is not whole. `selection`: what the agent
   appended is wrong, so correct it. `packet`: the packet itself cannot be read, or its file holds another packet than its name
   says, so report the context as unavailable and stop.
4. **The task says the same.** The context is unavailable only when the refusal says `packet`, or an exact copy still fails.
5. *(Amended 2026-12-26, loom#511.)* **The packet's path ends the issued command.** `--purpose` stands before `--packet`. A word
   or flag the reader does not know is the command's fault until a whole packet path has been read, and the selection's after
   it. Before, a stray word after the whole command asked for a new copy, and a misspelled `--purpose` counted as the agent's
   own addition. A command issued before this amendment has flags after its path; it is still read, but a word split off one of
   those flags is taken for an addition.
6. *(Amended 2026-12-26, loom#511.)* **A wrong `--archive-purpose` is named as such.** An inline predecessor of the other
   decoder says which purpose reads it, as a reference already did. A reference that names the wrong purpose for its own packet
   is the packet's fault, because no purpose the agent could append reads it.

## Consequences
- A refused read grants nothing, as before. It is one line on stderr. A quoted argument loses its line breaks, so no argument
  can make a refusal look like a page that was read.
- A refusal may quote the agent's own argument, the packet parser's bounded diagnostic, and the bounded error of a file that
  cannot be read. The reader runs with the agent's own rights, so none of it is new to the agent.
- The issued task text changes. A task issued by an older engine is not the text a newer one renders, so a review that is out
  when Loom is updated is dispatched again, as after every change of that text.
