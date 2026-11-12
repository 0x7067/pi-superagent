import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./styles.css";

document.documentElement.classList.add("js");
const root = document.getElementById("root");
if (root === null) throw new Error("Application root is missing");

createRoot(root).render(<App />);
