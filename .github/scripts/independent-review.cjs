// Set the commit status "independent-review" on the PR head: success only when a person other than the PR author
// approves the current head. Accounts of one person are grouped in vouched.json "people", so an approval from the
// author's second account does not count. Runs only from default-branch workflows (pull_request_target, workflow_run, schedule).
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

function independentApprovers({ author, headSha, reviews, people }) {
  const groups = Object.entries(people).flatMap(([p, logins]) => logins.map((l) => [l.toLowerCase(), `group:${p}`]));
  const byLogin = new Map(groups);
  const person = (login) => byLogin.get(login.toLowerCase()) ?? `account:${login.toLowerCase()}`;
  const latest = new Map();
  for (const r of reviews) if (r.state !== "COMMENTED" && r.state !== "PENDING") latest.set(r.user.login.toLowerCase(), r);
  return [...latest.values()]
    .filter((r) => r.state === "APPROVED" && r.commit_id === headSha && person(r.user.login) !== person(author))
    .map((r) => r.user.login);
}

// Every run checks every open PR, and all runs share one concurrency group (independent-review.yml).
// So the last run reads the latest reviews, and a lost or skipped trigger is fixed by the next run or the schedule.
module.exports = async ({ github, context, core }) => {
  const { people = {} } = JSON.parse(readFileSync(join(__dirname, "../vouched.json"), "utf8"));
  const open = await github.paginate(github.rest.pulls.list, { ...context.repo, state: "open", per_page: 100 });
  for (const pr of open) {
    const reviews = await github.paginate(github.rest.pulls.listReviews, { ...context.repo, pull_number: pr.number, per_page: 100 });
    const approvers = independentApprovers({ author: pr.user.login, headSha: pr.head.sha, reviews, people });
    const description = approvers.length
      ? `Approved by ${approvers.join(", ")}`.slice(0, 140)
      : "Needs an approval of the latest commit from a person who is not the author";
    const state = approvers.length ? "success" : "failure";
    // GitHub keeps at most 1000 statuses per commit and context, so write only when the result changes.
    const { data } = await github.rest.repos.getCombinedStatusForRef({ ...context.repo, ref: pr.head.sha, per_page: 100 });
    const current = data.statuses.find((s) => s.context === "independent-review");
    if (current?.state !== state || current?.description !== description) {
      await github.rest.repos.createCommitStatus({ ...context.repo, sha: pr.head.sha, context: "independent-review", state, description });
    }
    core.info(`#${pr.number}: ${description}`);
  }
};
module.exports.independentApprovers = independentApprovers;
