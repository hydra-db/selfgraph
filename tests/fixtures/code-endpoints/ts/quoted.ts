export async function quoted(method: string): Promise<void> {
  await fetch("/users/42", { "method": "PATCH" });
  await fetch("/items/7", { 'method': 'DELETE' });
  await fetch("/users/42", { method });
  await fetch("/users/42", { ["method"]: "PATCH" });
}
