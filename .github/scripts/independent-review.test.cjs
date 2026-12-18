const assert = require("node:assert/strict");
const test = require("node:test");
const { independentApprovers } = require("./independent-review.cjs");

const people = { arinjay: ["arrry-hydraDB", "jaywyawhare"] };
const review = (login, state, commit_id = "head") => ({ user: { login }, state, commit_id });
const run = (author, reviews) => independentApprovers({ author, headSha: "head", reviews, people });

test("approval from another person counts", () => {
  assert.deepEqual(run("jaywyawhare", [review("SohamRatnaparkhi", "APPROVED")]), ["SohamRatnaparkhi"]);
});
test("approval from the author's second account does not count", () => {
  assert.deepEqual(run("jaywyawhare", [review("arrry-hydraDB", "APPROVED")]), []);
});
test("approval of an older commit does not count", () => {
  assert.deepEqual(run("jaywyawhare", [review("SohamRatnaparkhi", "APPROVED", "old")]), []);
});
test("a later dismissal or change request replaces the approval", () => {
  assert.deepEqual(run("a", [review("b", "APPROVED"), review("b", "DISMISSED")]), []);
  assert.deepEqual(run("a", [review("b", "APPROVED"), review("b", "CHANGES_REQUESTED")]), []);
  assert.deepEqual(run("a", [review("b", "APPROVED"), review("b", "COMMENTED")]), ["b"]);
});
test("unmapped accounts are separate people", () => {
  assert.deepEqual(run("adityamishra-hydradb", [review("arrry-hydraDB", "APPROVED")]), ["arrry-hydraDB"]);
});
test("capitalization does not split one person", () => {
  assert.deepEqual(run("jaywyawhare", [review("arrry-hydradb", "APPROVED")]), []);
  assert.deepEqual(run("JaywyaWhare", [review("ARRRY-HYDRADB", "APPROVED")]), []);
});
test("an account named like a group is a separate person", () => {
  assert.deepEqual(run("jaywyawhare", [review("arinjay", "APPROVED")]), ["arinjay"]);
});
const fakeGitHub = (prs, reviews, statuses) => ({
  rest: {
    pulls: { list: "list", listReviews: "reviews" },
    repos: {
      createCommitStatus: async (s) => statuses.push(s),
      getCombinedStatusForRef: async ({ ref }) => ({ data: { statuses: statuses.filter((s) => s.sha === ref).reverse() } }),
    },
  },
  paginate: async (fn, args) => (fn === "list" ? prs : reviews[args.pull_number]),
});
const prs = [
  { number: 1, user: { login: "jaywyawhare" }, head: { sha: "a" } },
  { number: 2, user: { login: "jaywyawhare" }, head: { sha: "b" } },
];
const reviews = { 1: [review("arrry-hydraDB", "APPROVED", "a")], 2: [review("SohamRatnaparkhi", "APPROVED", "b")] };
const context = { repo: { owner: "o", repo: "r" } };

test("each run sets a status on every open PR", async () => {
  const check = require("./independent-review.cjs");
  const statuses = [];
  await check({ github: fakeGitHub(prs, reviews, statuses), context, core: { info() {} } });
  assert.deepEqual(statuses.map((s) => [s.sha, s.context, s.state]), [["a", "independent-review", "failure"], ["b", "independent-review", "success"]]);
});
test("a run with no review change sets no new status", async () => {
  const check = require("./independent-review.cjs");
  const statuses = [];
  const github = fakeGitHub(prs, reviews, statuses);
  await check({ github, context, core: { info() {} } });
  await check({ github, context, core: { info() {} } });
  assert.equal(statuses.length, 2);
  reviews[2] = [...reviews[2], review("SohamRatnaparkhi", "DISMISSED", "b")];
  await check({ github, context, core: { info() {} } });
  assert.deepEqual(statuses.map((s) => [s.sha, s.state]), [["a", "failure"], ["b", "success"], ["b", "failure"]]);
});
