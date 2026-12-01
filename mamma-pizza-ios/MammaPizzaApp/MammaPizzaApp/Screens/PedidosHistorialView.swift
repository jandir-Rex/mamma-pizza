import SwiftUI

struct PedidosHistorialView: View {
    @State private var pedidos: [Pedido] = []
    @State private var cargando = true
    @State private var error: String?

    // NUEVO: observar el estado de autenticación
    @Environment(AuthStore.self) private var auth

    @State private var filtroSeleccionado: FiltroPedidos = .activos

    enum FiltroPedidos: String, CaseIterable {
        case activos = "En curso"
        case cancelados = "Cancelados"
        case anteriores = "Anteriores"
    }

    private var pedidosFiltrados: [Pedido] {
        switch filtroSeleccionado {
        case .activos: return pedidos.filter(\.activo)
        case .cancelados: return pedidos.filter { $0.estado == "CANCELADO" }
        case .anteriores: return pedidos.filter { !$0.activo && $0.estado != "CANCELADO" }
        }
    }

    var body: some View {
        NavigationStack {
            Group {
                if cargando && pedidos.isEmpty {
                    ProgressView()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let error, pedidos.isEmpty {
                    ContentUnavailableView {
                        Label("No se pudieron cargar tus pedidos", systemImage: "exclamationmark.triangle")
                    } description: {
                        Text(error)
                    } actions: {
                        Button("Reintentar") {
                            Task { await cargar() }
                        }
                    }
                } else if pedidos.isEmpty {
                    ContentUnavailableView(
                        "Todavía no tienes pedidos",
                        systemImage: "receipt",
                        description: Text("Realiza tu primer pedido para verlo aquí")
                    )
                } else {
                    VStack(spacing: 0) {
                        // Barra de filtros fija
                        HStack(spacing: 8) {
                            ForEach(FiltroPedidos.allCases, id: \.self) { filtro in
                                Button {
                                    withAnimation(.snappy) { filtroSeleccionado = filtro }
                                } label: {
                                    Text(filtro.rawValue)
                                        .font(.subheadline.weight(.semibold))
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 6)
                                        .background(filtroSeleccionado == filtro ? AppColors.primary : Color.clear)
                                        .foregroundStyle(filtroSeleccionado == filtro ? .white : AppColors.gris)
                                        .clipShape(Capsule())
                                }
                            }
                            Spacer()
                        }
                        .padding(.horizontal, 20)
                        .padding(.vertical, 8)
                        .background(AppColors.bg) // Fondo para que no se vea el scroll detrás

                        // Lista con scroll
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 12) {
                                if pedidosFiltrados.isEmpty {
                                    ContentUnavailableView("Sin pedidos", systemImage: "receipt", description: Text("No hay pedidos en esta categoría"))
                                        .padding(.top, 40)
                                } else {
                                    ForEach(pedidosFiltrados) { p in
                                        NavigationLink(value: p.id) {
                                            FilaPedido(pedido: p)
                                        }
                                        .buttonStyle(.presion)
                                    }
                                }
                            }
                            .padding(.horizontal, 20)
                            .padding(.top, 8)
                        }
                    }
                    .contentMargins(.bottom, 70, for: .scrollContent)
                }
            }
            .fondoApp()
            .navigationTitle("Mis pedidos")
            .navigationDestination(for: Int.self) {
                SeguimientoView(pedidoId: $0)
            }
            .refreshable {
                await cargar()
            }
            .conCarritoFlotante()
        }
        .task {
            await cargar()
        }

        // Limpiar pedidos cuando cambia el usuario (logout o cambio de cuenta).
        // Observamos el ID (no el Bool `usuario == nil`) porque si el usuario A cierra sesión
        // y entra B directamente, el Bool no cambia, pero el ID sí.
        .onChange(of: auth.usuario?.id) { _, nuevoId in
            pedidos = []
            if nuevoId != nil {
                Task { await cargar() }
            }
        }

        // NUEVO: solicitar autenticación para consultar pedidos
        .sesionRequerida(
            titulo: "Tus pedidos",
            mensaje: "Inicia sesión para ver y seguir tus pedidos",
            icono: "receipt"
        )
    }

    private func seccion(_ titulo: String, _ lista: [Pedido]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            EncabezadoSeccion(titulo)

            ForEach(lista) { p in
                NavigationLink(value: p.id) {
                    FilaPedido(pedido: p)
                }
                .buttonStyle(.presion)
            }
        }
    }

    private func cargar() async {
        if pedidos.isEmpty {
            cargando = true
        }

        error = nil
        defer { cargando = false }

        do {
            pedidos = try await PedidosService.misPedidos()
                .sorted { $0.createdAt > $1.createdAt }
        } catch {
            if Task.isCancelled { return }
            self.error = error.localizedDescription
        }
    }
}


private struct FilaPedido: View {
    let pedido: Pedido

    var body: some View {
        let color = EstadoPedidoUI.color(pedido.estado)

        HStack(alignment: .top, spacing: 14) {
            Image(systemName: EstadoPedidoUI.icono(pedido.estado))
                .font(.headline)
                .foregroundStyle(EstadoPedidoUI.colorTexto(pedido.estado))
                .frame(width: 44, height: 44)
                .background(
                    color.opacity(0.14),
                    in: RoundedRectangle(cornerRadius: 14, style: .continuous)
                )
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 6) {
                HStack {
                    Text("Pedido #\(pedido.codigo)")
                        .font(.headline)
                        .foregroundStyle(AppColors.texto)

                    Spacer()

                    Text(pedido.total.soles)
                        .font(.precio(.headline))
                        .foregroundStyle(AppColors.primary)
                }

                InsigniaEstado(estado: pedido.estado)

                Text("\(pedido.esDelivery ? "Delivery" : "Recojo") · \(pedido.cantidadItems) items · \(pedido.createdAt.formatted(date: .abbreviated, time: .shortened))")
                    .font(.footnote)
                    .foregroundStyle(AppColors.gris)
            }

            Image(systemName: "chevron.right")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(AppColors.grisClaro)
                .padding(.top, 14)
        }
        .tarjeta(padding: 14)
        .overlay {
            if pedido.activo {
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .strokeBorder(color.opacity(0.45), lineWidth: 1.5)
            }
        }
        .accessibilityElement(children: .combine)
    }
}
