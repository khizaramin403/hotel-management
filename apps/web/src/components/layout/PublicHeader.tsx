"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import {
  CalendarOutlined,
  DashboardOutlined,
  LogoutOutlined,
  MenuOutlined,
  MessageOutlined,
} from "@ant-design/icons";
import { Avatar, Button, Drawer, Dropdown, Skeleton, Tooltip, type MenuProps } from "antd";
import { NotificationBell, PushNotificationMenuItem } from "@/features/notifications";
import { PUBLIC_NAV_ITEMS, getPostLoginHome } from "@/lib/navigation";
import { useAppDispatch, useAppSelector } from "@/store/hooks";
import { selectAuthStatus, selectAuthUser } from "@/store/slices/authSlice";
import { getUserInitials, performClientLogout } from "./layoutUtils";

function isPublicNavActive(route: string, pathname: string, hash: string): boolean {
  if (route === "/") {
    return (
      (pathname === "/" && hash !== "#facilities" && hash !== "#contact") ||
      pathname.startsWith("/rooms/")
    );
  }
  if (route.startsWith("/#")) {
    return pathname === "/" && hash === route.slice(1);
  }
  return pathname === route;
}

function getScrollBehavior(): ScrollBehavior {
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    return "auto";
  }
  return "smooth";
}

export function PublicHeader() {
  const pathname = usePathname();
  const router = useRouter();
  const dispatch = useAppDispatch();
  const queryClient = useQueryClient();
  const user = useAppSelector(selectAuthUser);
  const authStatus = useAppSelector(selectAuthStatus);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeHash, setActiveHash] = useState("");
  const mobileDrawerTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    const syncHash = () => {
      setActiveHash(window.location.hash);
    };
    syncHash();
    window.addEventListener("hashchange", syncHash);
    return () => window.removeEventListener("hashchange", syncHash);
  }, [pathname]);

  const handlePublicNavClick = (route: string, closeDrawer = false) => {
    if (closeDrawer) {
      setDrawerOpen(false);
    }

    if (route === "/") {
      setActiveHash("");
      return;
    }

    if (!route.startsWith("/#")) {
      return;
    }

    const hash = route.slice(1);
    const targetId = hash.slice(1);
    setActiveHash(hash);

    if (pathname === "/") {
      const scrollToTarget = () => {
        const element = document.getElementById(targetId);
        if (element && typeof element.scrollIntoView === "function") {
          element.scrollIntoView({ behavior: getScrollBehavior(), block: "start" });
        }
      };

      if (closeDrawer) {
        window.setTimeout(scrollToTarget, 0);
      } else {
        scrollToTarget();
      }
    }
  };

  const isAuthPending = authStatus === "idle" || authStatus === "loading";

  const handleLogout = async () => {
    setDrawerOpen(false);
    await performClientLogout(dispatch, queryClient);
    router.push("/");
  };

  const dropdownItems: MenuProps["items"] = user
    ? [
        ...(user.role === "guest"
          ? [
              {
                key: "my-bookings",
                icon: <CalendarOutlined aria-hidden="true" />,
                label: <Link href="/my-bookings">My bookings</Link>,
              },
              {
                key: "chat",
                icon: <MessageOutlined aria-hidden="true" />,
                label: <Link href="/chat">Chat</Link>,
              },
            ]
          : [
              {
                key: "dashboard",
                icon: <DashboardOutlined aria-hidden="true" />,
                label: <Link href={getPostLoginHome(user.role)}>Dashboard</Link>,
              },
            ]),
        { type: "divider" as const },
        {
          key: "push-notifications",
          label: <PushNotificationMenuItem />,
        },
        { type: "divider" as const },
        {
          key: "logout",
          icon: <LogoutOutlined aria-hidden="true" />,
          label: "Log out",
          onClick: () => {
            void handleLogout();
          },
        },
      ]
    : [];

  return (
    <header className="h-16 border-b border-line bg-neutral-0">
      <div className="mx-auto flex h-full max-w-container items-center justify-between px-4 md:px-6">
        <div className="flex items-center gap-8">
          <Link
            href="/"
            onClick={() => handlePublicNavClick("/")}
            className="font-serif text-[22px] font-semibold leading-[28px] tracking-[-0.01em] text-ink no-underline"
          >
            Grand Hotel
          </Link>

          <nav aria-label="Primary" className="hidden items-center gap-6 md:flex">
            {PUBLIC_NAV_ITEMS.map((item) => {
              const active = isPublicNavActive(item.route, pathname, activeHash);
              return (
                <Link
                  key={item.route}
                  href={item.route}
                  aria-current={active ? "page" : undefined}
                  onClick={() => handlePublicNavClick(item.route)}
                  className={`border-b-2 py-1 font-sans text-[14px] font-medium leading-[22px] no-underline transition-colors ${
                    active
                      ? "border-green-600 text-green-600"
                      : "border-transparent text-muted hover:text-ink"
                  }`}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="flex items-center gap-3">
          {isAuthPending ? (
            <Skeleton.Button active size="small" />
          ) : user ? (
            <>
              <NotificationBell />

              <Dropdown menu={{ items: dropdownItems }} trigger={["click"]} placement="bottomRight">
                <button
                  type="button"
                  className="flex min-h-[44px] cursor-pointer items-center gap-2 rounded-md border border-transparent bg-transparent px-2 py-1 text-left transition-colors hover:bg-green-50 lg:min-h-[40px]"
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
            </>
          ) : (
            <Button
              type="primary"
              className="hidden min-h-[44px] md:inline-flex lg:h-8 lg:min-h-0"
              onClick={() => router.push("/login")}
            >
              Login
            </Button>
          )}

          <div className="md:hidden">
            <Tooltip title="Open navigation menu">
              <Button
                ref={mobileDrawerTriggerRef}
                type="text"
                icon={<MenuOutlined className="text-[24px]" aria-hidden="true" />}
                aria-label="Open navigation menu"
                className="min-h-[44px] min-w-[44px]"
                onClick={() => setDrawerOpen(true)}
              />
            </Tooltip>
          </div>
        </div>
      </div>

      <Drawer
        title={<span className="font-serif text-[20px] font-semibold text-ink">Grand Hotel</span>}
        placement="right"
        width={280}
        open={drawerOpen}
        onClose={() => {
          setDrawerOpen(false);
          window.setTimeout(() => {
            if (mobileDrawerTriggerRef.current?.isConnected) {
              mobileDrawerTriggerRef.current.focus();
            }
          }, 0);
        }}
      >
        <nav aria-label="Mobile" className="flex flex-col gap-1">
          {PUBLIC_NAV_ITEMS.map((item) => {
            const active = isPublicNavActive(item.route, pathname, activeHash);
            return (
              <Link
                key={item.route}
                href={item.route}
                aria-current={active ? "page" : undefined}
                onClick={() => handlePublicNavClick(item.route, true)}
                className={`flex min-h-[44px] items-center rounded-md px-3 font-sans text-[14px] font-medium no-underline ${
                  active ? "bg-green-50 text-green-600" : "text-ink hover:bg-canvas"
                }`}
              >
                {item.label}
              </Link>
            );
          })}

          <div className="my-3 border-t border-line" />

          {user ? (
            <>
              {user.role === "guest" ? (
                <>
                  <Link
                    href="/my-bookings"
                    onClick={() => setDrawerOpen(false)}
                    className="flex min-h-[44px] items-center gap-3 rounded-md px-3 font-sans text-[14px] font-medium text-ink no-underline hover:bg-canvas"
                  >
                    <CalendarOutlined aria-hidden="true" />
                    <span>My bookings</span>
                  </Link>
                  <Link
                    href="/chat"
                    onClick={() => setDrawerOpen(false)}
                    className="flex min-h-[44px] items-center gap-3 rounded-md px-3 font-sans text-[14px] font-medium text-ink no-underline hover:bg-canvas"
                  >
                    <MessageOutlined aria-hidden="true" />
                    <span>Chat</span>
                  </Link>
                </>
              ) : (
                <Link
                  href={getPostLoginHome(user.role)}
                  onClick={() => setDrawerOpen(false)}
                  className="flex min-h-[44px] items-center gap-3 rounded-md px-3 font-sans text-[14px] font-medium text-ink no-underline hover:bg-canvas"
                >
                  <DashboardOutlined aria-hidden="true" />
                  <span>Dashboard</span>
                </Link>
              )}
              <Button
                type="default"
                block
                className="mt-2 min-h-[44px]"
                icon={<LogoutOutlined aria-hidden="true" />}
                onClick={() => {
                  void handleLogout();
                }}
              >
                Log out
              </Button>
            </>
          ) : (
            <Button
              type="primary"
              block
              className="min-h-[44px]"
              onClick={() => {
                setDrawerOpen(false);
                router.push("/login");
              }}
            >
              Login
            </Button>
          )}
        </nav>
      </Drawer>
    </header>
  );
}
