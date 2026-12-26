// Test-build replacement for `node:test` inside workerd (Task 015 CF-2): collects the cases that
// `sqlPortContract()` registers so the harness Worker can run them one by one inside a Durable
// Object. Only `describe` and `test` are provided (all the contract uses).

type Case = { name: string; fn: () => unknown };
let cases: Case[] = [];
let prefix: string[] = [];

export function describe(name: string, fn: () => void): void {
  prefix.push(name);
  try {
    fn();
  } finally {
    prefix.pop();
  }
}

export function test(name: string, fn: () => unknown): void {
  cases.push({ name: [...prefix, name].join(" > "), fn });
}

export const it = test;

export function resetCollected(): void {
  cases = [];
  prefix = [];
}

export const collected = (): readonly Case[] => cases;
