export const PLUGINS_COMMANDS_NOW =
  "  check      check plugin manifests; Ardia only runs manifest 3\n" +
  "  remove     remove a plugin\n" +
  "  enable     turn a plugin on (older Ardia only; else use Settings › Plugins)\n" +
  "  disable    turn a plugin off (older Ardia only)\n" +
  "  call       call one of a plugin's tools and print its result as JSON (older Ardia only)\n";
const PLUGINS_COMMANDS_THEN =
  "  check      check plugin manifests against plugin.schema.json\n" +
  "  remove     remove a plugin (through Ardia when it's running)\n" +
  "  enable     ask Ardia to show a plugin's consent sheet\n" +
  "  disable    turn a plugin off\n" +
  "  call       call one of a plugin's tools and print its result as JSON\n";
export const STARTS_OFF_NOW = "and a plugin new to it starts off: turning one on shows what it gets";
const STARTS_OFF_THEN = "and every plugin starts off: turning one on shows what it gets";

export function pluginsHelpAtCapture(text: string): string {
  return text.replace(PLUGINS_COMMANDS_NOW, PLUGINS_COMMANDS_THEN).replace(STARTS_OFF_NOW, STARTS_OFF_THEN);
}
