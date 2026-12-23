import { Layout } from "./components/Layout";
import { resolve } from "./routes";

export function App({ path }: { path: string }) {
  const route = resolve(path);
  const Page = route.component;
  return (
    <Layout path={route.path}>
      <Page />
    </Layout>
  );
}
