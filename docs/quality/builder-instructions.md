# Quality Manager instructions for planners and builders
- [when: tests/**] Write real-git tests so they also run as root (give the fixtures to the project's user), and skip as root only tests that stand in for root-only commands. (why: CI runs as root, so a group skipped there gives no protection; it-751 already had to undo this once.)
