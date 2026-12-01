import { createSlice, type PayloadAction } from "@reduxjs/toolkit";

export type SocketConnectionStatus = "disconnected" | "connecting" | "connected";

export interface UiState {
  sidebarCollapsed: boolean;
  mobileMenuOpen: boolean;
  socketStatus: SocketConnectionStatus;
}

const initialState: UiState = {
  sidebarCollapsed: false,
  mobileMenuOpen: false,
  socketStatus: "disconnected",
};

const uiSlice = createSlice({
  name: "ui",
  initialState,
  reducers: {
    toggleSidebar(state) {
      state.sidebarCollapsed = !state.sidebarCollapsed;
    },
    setSidebarCollapsed(state, action: PayloadAction<boolean>) {
      state.sidebarCollapsed = action.payload;
    },
    toggleMobileMenu(state) {
      state.mobileMenuOpen = !state.mobileMenuOpen;
    },
    setMobileMenuOpen(state, action: PayloadAction<boolean>) {
      state.mobileMenuOpen = action.payload;
    },
    setSocketStatus(state, action: PayloadAction<SocketConnectionStatus>) {
      state.socketStatus = action.payload;
    },
  },
});

export const {
  toggleSidebar,
  setSidebarCollapsed,
  toggleMobileMenu,
  setMobileMenuOpen,
  setSocketStatus,
} = uiSlice.actions;
export const uiReducer = uiSlice.reducer;

export const selectSidebarCollapsed = (state: { ui: UiState }) => state.ui.sidebarCollapsed;
export const selectMobileMenuOpen = (state: { ui: UiState }) => state.ui.mobileMenuOpen;
export const selectSocketStatus = (state: { ui: UiState }) => state.ui.socketStatus;
