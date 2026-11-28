"use client";

import {
  ClockCircleOutlined,
  CoffeeOutlined,
  CustomerServiceOutlined,
  EnvironmentOutlined,
  LaptopOutlined,
  MailOutlined,
  MessageOutlined,
  PhoneOutlined,
  SunOutlined,
  WifiOutlined,
} from "@ant-design/icons";

export type HomeSectionIconName =
  | "wifi"
  | "coffee"
  | "reception"
  | "workspace"
  | "sun"
  | "clock"
  | "phone"
  | "mail"
  | "location"
  | "message";

export interface HomeSectionIconProps {
  name: HomeSectionIconName;
  className?: string;
}

export function HomeSectionIcon({ name, className }: HomeSectionIconProps) {
  switch (name) {
    case "wifi":
      return <WifiOutlined className={className} aria-hidden="true" />;
    case "coffee":
      return <CoffeeOutlined className={className} aria-hidden="true" />;
    case "reception":
      return <CustomerServiceOutlined className={className} aria-hidden="true" />;
    case "workspace":
      return <LaptopOutlined className={className} aria-hidden="true" />;
    case "sun":
      return <SunOutlined className={className} aria-hidden="true" />;
    case "clock":
      return <ClockCircleOutlined className={className} aria-hidden="true" />;
    case "phone":
      return <PhoneOutlined className={className} aria-hidden="true" />;
    case "mail":
      return <MailOutlined className={className} aria-hidden="true" />;
    case "location":
      return <EnvironmentOutlined className={className} aria-hidden="true" />;
    case "message":
      return <MessageOutlined className={className} aria-hidden="true" />;
  }
}
