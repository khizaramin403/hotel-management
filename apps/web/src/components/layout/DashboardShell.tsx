"use client";

import { useEffect, useRef, type ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import {
  HomeOutlined,
  LogoutOutlined,
  MenuFoldOutlined,
  MenuOutlined,
  MenuUnfoldOutlined,
} from "@ant-design/icons";
import { Avatar, Button, Drawer, Dropdown, Layout, Menu, Tooltip, type MenuProps } from "antd";
import { NotificationBell, PushNotificationMenuItem } from "@/features/notifications";
import {
  getDashboardNavItems,
  getDashboardPageTitle,
  matchDashboardNavItem,
} from "@/lib/navigation";
import { useAppDispatch, useAppSelector } from "@/store/hooks";
import { selectAuthUser } from "@/store/slices/authSlice";
import {
  selectMobileMenuOpen,
  selectSidebarCollapsed,
  setMobileMenuOpen,
  toggleSidebar,
} from "@/store/slices/uiSlice";
import { getUserInitials, performClientLogout } from "./layoutUtils";

const { Sider, Header, Content } = Layout;

export interface DashboardShellProps {
  children: ReactNode;
}

export function DashboardShell({ children }: DashboardShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const dispatch = useAppDispatch();
  const queryClient = useQueryClient();
  const user = useAppSelector(selectAuthUser);
  const sidebarCollapsed = useAppSelector(selectSidebarCollapsed);
  const mobileMenuOpen = useAppSelector(selectMobileMenuOpen);
  const mobileMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const contentScrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (contentScrollRef.current) {
      contentScrollRef.current.scrollTop = 0;
    }
  }, [pathname]);

  const navItems = getDashboardNavItems(user?.role);
  const matchedItem = matchDashboardNavItem(pathname);
  const selectedKeys = matchedItem ? [matchedItem.route] : [];
  const pageTitle = getDashboardPageTitle(pathname);

  const menuItems: MenuProps["items"] = navItems.map((item) => {
    const Icon = item.icon;
    return {
      key: item.route,
      icon: <Icon className="text-[20px]" aria-hidden="true" />,
      label: <Link href={item.route}>{item.label}</Link>,
    };
  });

  const handleLogout = async () => {
    dispatch(setMobileMenuOpen(false));
    await performClientLogout(dispatch, queryClient);
    router.push("/login");
  };

  const avatarMenuItems: MenuProps["items"] = [
    {
      key: "hotel",
      icon: <HomeOutlined aria-hidden="true" />,
      label: <Link href="/">Public site</Link>,
    },
    { type: "divider" },
    {
      key: "push-notifications",
      label: <PushNotificationMenuItem />,
    },
    { type: "divider" },
    {
      key: "logout",
      icon: <LogoutOutlined aria-hidden="true" />,
      label: "Log out",
      onClick: () => {
        void handleLogout();
      },
    },
  ];

  const renderBrandHeader = (collapsed: boolean) => (
    <div
      className={`flex h-16 shrink-0 items-center border-b border-green-700 px-4 ${
        collapsed ? "justify-center" : "justify-start"
      }`}
    >
      <Tooltip title={collapsed ? "Grand Hotel" : undefined} placement="right">
        <Link
          href={navItems[0]?.route ?? "/dashboard"}
          className="font-serif text-[20px] font-semibold leading-[28px] tracking-[-0.01em] text-neutral-0 no-underline"
        >
          {collapsed ? "GH" : "Grand Hotel"}
        </Link>
      </Tooltip>
    </div>
  );

  const renderSidebarNav = (collapsed: boolean, onNavigate?: () => void) => (
    <div className="flex-1 overflow-y-auto overflow-x-hidden py-2">
      {!collapsed && navItems.length > 0 ? (
        <div className="px-6 pt-3 pb-2 font-sans text-[12px] font-semibold uppercase tracking-[0.06em] text-green-300">
          {navItems[0].section}
        </div>
      ) : null}
      <Menu
        theme="dark"
        mode="inline"
        inlineCollapsed={collapsed}
        selectedKeys={selectedKeys}
        items={menuItems}
        onClick={onNavigate}
        className="dashboard-sidebar-menu border-inline-end-0"
      />
    </div>
  );

  const collapseToggleButton = (
    <button
      type="button"
      aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
      onClick={() => dispatch(toggleSidebar())}
      className={`flex h-10 w-full cursor-pointer items-center rounded-md border-0 bg-transparent text-[#B7C7C2] transition-colors duration-[120ms] hover:bg-white/10 hover:text-neutral-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-0 ${
        sidebarCollapsed ? "justify-center px-0" : "gap-3 px-3"
      }`}
    >
      {sidebarCollapsed ? (
        <MenuUnfoldOutlined className="text-[18px]" aria-hidden="true" />
      ) : (
        <>
          <MenuFoldOutlined className="text-[18px]" aria-hidden="true" />
          <span className="font-sans text-[14px] font-medium leading-[20px]">Collapse</span>
        </>
      )}
    </button>
  );

  return (
    <Layout className="!h-dvh !overflow-hidden bg-canvas">
      <div className="hidden lg:sticky lg:top-0 lg:block lg:h-screen lg:max-h-full lg:shrink-0 lg:self-start">
        <Sider
          width={240}
          collapsedWidth={72}
          collapsible
          collapsed={sidebarCollapsed}
          trigger={null}
          className="dashboard-sider h-full !bg-green-800"
        >
          {renderBrandHeader(sidebarCollapsed)}
          {renderSidebarNav(sidebarCollapsed)}
          <div className="shrink-0 border-t border-green-700 p-2">
            {sidebarCollapsed ? (
              <Tooltip title="Expand sidebar" placement="right">
                {collapseToggleButton}
              </Tooltip>
            ) : (
              collapseToggleButton
            )}
          </div>
        </Sider>
      </div>

      <Drawer
        placement="left"
        width={280}
        open={mobileMenuOpen}
        onClose={() => {
          dispatch(setMobileMenuOpen(false));
          window.setTimeout(() => {
            if (mobileMenuTriggerRef.current?.isConnected) {
              mobileMenuTriggerRef.current.focus();
            }
          }, 0);
        }}
        title={
          <span className="font-serif text-[20px] font-semibold text-neutral-0">Grand Hotel</span>
        }
        rootClassName="dashboard-nav-drawer"
        styles={{ body: { padding: 0, display: "flex", flexDirection: "column" } }}
      >
        {renderSidebarNav(false, () => dispatch(setMobileMenuOpen(false)))}
      </Drawer>

      <Layout className="min-h-0 min-w-0 flex-1 !overflow-hidden bg-canvas">
        <Header className="flex h-16 shrink-0 items-center justify-between border-b border-line !px-4 lg:!px-6">
          <div className="flex min-w-0 items-center gap-3">
            <div className="lg:hidden">
              <Tooltip title="Open navigation menu">
                <Button
                  ref={mobileMenuTriggerRef}
                  type="text"
                  icon={<MenuOutlined className="text-[24px]" aria-hidden="true" />}
                  aria-label="Open navigation menu"
                  className="min-h-[44px] min-w-[44px]"
                  onClick={() => dispatch(setMobileMenuOpen(true))}
                />
              </Tooltip>
            </div>

            <h3 className="m-0 truncate font-serif text-[20px] font-medium leading-[28px] text-ink md:text-[22px] md:leading-[30px]">
              {pageTitle}
            </h3>
          </div>

          <div className="flex items-center gap-3">
            <NotificationBell />

            {user ? (
              <Dropdown
                menu={{ items: avatarMenuItems }}
                trigger={["click"]}
                placement="bottomRight"
              >
                <button
                  type="button"
                  className="flex min-h-[44px] cursor-pointer items-center gap-2 rounded-md border border-transparent bg-transparent px-2 py-1 text-left transition-colors hover:bg-green-50 md:min-h-[40px]"
                >
                  <Avatar
                    size={32}
                    aria-hidden="true"
                    className="bg-green-600 font-sans text-[13px] font-medium text-neutral-0"
                  >
                    {getUserInitials(user.name)}
                  </Avatar>
                  <span className="hidden font-sans text-[14px] font-medium text-ink sm:inline">
                    {user.name}
                  </span>
                  <span className="sr-only"> account menu</span>
                </button>
              </Dropdown>
            ) : null}
          </div>
        </Header>

        <Content className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas">
          <div
            ref={contentScrollRef}
            data-testid="dashboard-scroll-container"
            className="min-h-0 flex-1 overflow-y-auto"
          >
            <div key={pathname} className="page-fade-in mx-auto w-full max-w-[1440px] p-4 lg:p-6">
              {children}
            </div>
          </div>
        </Content>
      </Layout>
    </Layout>
  );
}
