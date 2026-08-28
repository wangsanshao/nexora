export default {
  "*": () => ["pnpm check", "git diff --check --cached"],
};
