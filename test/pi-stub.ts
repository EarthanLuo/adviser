// Lightweight hosts for entry-point tests. The separate CLI smoke runs with real Pi modules.
export const getAgentDir = () => process.env.ADVISOR_TEST_DIR!;
const identity = (value: unknown) => value;
export const Type = { Object: identity, Optional: identity, String: identity, Boolean: identity };
export const Key = { pageUp: "pageUp", pageDown: "pageDown" };
export const matchesKey = (input: string, key: string) => input === key;
export const truncateToWidth = (text: string, width: number) => text.slice(0, width);
export const wrapTextWithAnsi = (text: string, width: number) => text.match(new RegExp(`.{1,${width}}`, "g")) ?? [];
export const getMarkdownTheme = () => ({});
export const theme = { fg: (_: string, text: string) => text, bold: identity };
export class Text {
	text: string;
	constructor(text: string) { this.text = text; }
	render() { return this.text.split("\n"); }
}
export class Markdown extends Text {}
export class DynamicBorder { render() { return ["---"]; } }
export class Container {
	children: Text[] = [];
	addChild(component: Text) { this.children.push(component); }
	render() { return this.children.flatMap((child) => child.render()); }
}
