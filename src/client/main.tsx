import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "@fontsource/b612/latin-400.css";
import "@fontsource/b612/latin-700.css";
import "@fontsource/b612-mono/latin-400.css";
import "@fontsource/b612-mono/latin-700.css";
import "@fontsource/doto/latin-700.css";
import "@fontsource/doto/latin-900.css";
import "./styles.css";

const root = document.getElementById("root");
if (root === null) throw new Error("Application root is missing");

createRoot(root).render(<App />);
