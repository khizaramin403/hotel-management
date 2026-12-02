import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { Provider } from "react-redux";
import { describe, expect, it, vi } from "vitest";
import { AntdProvider } from "@/providers/AntdProvider";
import { makeStore } from "@/store";
import { setAuthUser } from "@/store/slices/authSlice";
import { DashboardShell } from "./DashboardShell";

vi.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/bookings",
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
  }),
}));

describe("DashboardShell", () => {
  it("renders collapse toggle inside the sidebar, keeps mobile menu trigger hidden on lg, and preserves collapsed icons", () => {
    const store = makeStore();
    store.dispatch(
      setAuthUser({
        id: 3,
        name: "Hina Malik",
        email: "admin@example.com",
        role: "admin",
      }),
    );

    const queryClient = new QueryClient();
    const { container } = render(
      <Provider store={store}>
        <QueryClientProvider client={queryClient}>
          <AntdProvider>
            <DashboardShell>
              <div>Content</div>
            </DashboardShell>
          </AntdProvider>
        </QueryClientProvider>
      </Provider>,
    );

    const sider = container.querySelector("aside.ant-layout-sider");
    expect(sider).not.toBeNull();
    const stickyWrapper = sider?.parentElement;
    expect(stickyWrapper?.className).toContain("lg:sticky");
    expect(stickyWrapper?.className).toContain("lg:top-0");
    expect(stickyWrapper?.className).toContain("lg:h-screen");
    expect(stickyWrapper?.className).toContain("lg:max-h-full");
    expect(stickyWrapper?.className).toContain("lg:self-start");

    const outerLayout = stickyWrapper?.parentElement;
    expect(outerLayout?.className).toContain("!h-dvh");
    expect(outerLayout?.className).toContain("!overflow-hidden");

    const scrollContainer = screen.getByTestId("dashboard-scroll-container");
    expect(scrollContainer.className).toContain("overflow-y-auto");

    const collapseBtn = screen.getByRole("button", { name: "Collapse sidebar" });
    expect(sider?.contains(collapseBtn)).toBe(true);

    const header = container.querySelector("header.ant-layout-header");
    expect(header?.contains(collapseBtn)).toBe(false);

    const mobileTrigger = screen.getByRole("button", { name: "Open navigation menu" });
    expect(mobileTrigger.closest(".lg\\:hidden")).not.toBeNull();

    fireEvent.click(collapseBtn);

    expect(store.getState().ui.sidebarCollapsed).toBe(true);
    const expandBtn = screen.getByRole("button", { name: "Expand sidebar" });
    expect(sider?.contains(expandBtn)).toBe(true);
    expect(sider?.textContent).toContain("GH");
    expect(sider?.querySelector(".ant-menu-inline-collapsed")).not.toBeNull();
    expect(sider?.querySelectorAll(".ant-menu-item .ant-menu-item-icon").length).toBe(6);
  });
});
