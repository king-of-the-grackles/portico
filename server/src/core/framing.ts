// The frames Portico puts around what it hands an agent live in the plugin's folder, because the plugin builds the
// same frame itself: for a message whose signature it checked, the session is shown the words that were checked,
// framed on this side, and not a frame taken on trust. The server uses the one implementation from there.
export * from "../../../plugin-claude-code/src/framing";
