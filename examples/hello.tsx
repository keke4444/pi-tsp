/** @jsxImportSource @oh-my-pi/pi-tui */
import { createSurface, For, settle, signal, startHost } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";

const lines = signal<string[]>(["Hello from pi-tsp on Tern Surface Protocol", "Type q to quit"]);
const surface = createSurface(() => ({
	main: (
		<col gap="sm">
			<text text="pi-tsp prototype" />
			<For each={lines}>{line => <text text={line} />}</For>
		</col>
	),
	dock: <text text={() => `${lines().length} lines · q quits`} />,
}));

const host = await startHost({
	surface,
	theme: currentTheme,
	title: "pi-tsp",
	onKey: key => {
		if (key.id === "q") {
			void host.stop();
			return true;
		}
		for (const node of surface.main()) settle(node);
		lines.set([...lines(), `pressed ${key.id}`]);
		return true;
	},
});
