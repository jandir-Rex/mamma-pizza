import SwiftUI

struct CheckoutView: View {
    var onConfirmado: (_ id: Int, _ codigo: String) -> Void

    @Environment(CarritoStore.self) private var carrito
    @Environment(\.dismiss) private var dismiss

    private enum MetodoPago: String { case yape = "YAPE", efectivo = "EFECTIVO" }

    @State private var direcciones: [Direccion] = []
    @State private var seleccionadaId: Int?
    @State private var metodo: MetodoPago = .yape
    @State private var cargando = true
    @State private var enviando = false
    @State private var error: String?
    @State private var mostrandoMapa = false

    // Eliminar dirección
    @State private var porEliminar: Direccion?
    @State private var eliminadas = 0 // dispara el háptico de éxito

    // Pago
    @State private var captura: CapturaYape?
    @State private var yapeNombre = ""
    @State private var montoExacto = false
    @State private var pagaConTexto = ""

    /// Motivo visible por el que el botón está deshabilitado (nil = listo).
    private var motivoBloqueo: String? {
        if cargando { return "Cargando tus direcciones…" }
        if seleccionadaId == nil { return "Elige o agrega una dirección de entrega" }
        switch metodo {
        case .yape:
            if captura == nil { return "Adjunta la captura de tu Yape" }
            if yapeNombre.trimmingCharacters(in: .whitespaces).count < 2 { return "Indica el nombre de quien yapeó" }
        case .efectivo:
            if !montoExacto {
                guard let v = parsearMonto(pagaConTexto), v >= carrito.total else {
                    return "Indica con cuánto pagarás (mínimo \(carrito.total.soles))"
                }
            }
        }
        return nil
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                resumen
                seccionDireccion
                seccionPago
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 20)
        }
        .scrollDismissesKeyboard(.interactively)
        .fondoApp()
        .navigationTitle("Confirmar pedido")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .cancellationAction) { Button("Cancelar") { dismiss() } }
        }
        .safeAreaInset(edge: .bottom) { barraInferior }
        .interactiveDismissDisabled(enviando)
        .task { await cargarDirecciones() }
        .sensoryFeedback(.success, trigger: eliminadas)
        .sheet(isPresented: $mostrandoMapa) {
            SeleccionarUbicacionView { nueva in
                direcciones.insert(nueva, at: 0)
                seleccionadaId = nueva.id
                error = nil
            }
        }
        .confirmationDialog("¿Eliminar dirección?",
                            isPresented: Binding(get: { porEliminar != nil },
                                                 set: { if !$0 { porEliminar = nil } }),
                            titleVisibility: .visible, presenting: porEliminar) { d in
            Button("Eliminar", role: .destructive) { Task { await eliminarDireccion(d) } }
            Button("Cancelar", role: .cancel) { porEliminar = nil }
        } message: { Text($0.zona) }
    }

    // MARK: Secciones

    private var resumen: some View {
        VStack(alignment: .leading, spacing: 8) {
            EncabezadoSeccion("Tu pedido")
            VStack(spacing: 8) {
                ForEach(carrito.items, id: \.id) { item in
                    HStack(alignment: .top, spacing: 8) {
                        Text("\(item.cantidad)×")
                            .font(.footnote.weight(.bold))
                            .foregroundStyle(AppColors.primary)
                        VStack(alignment: .leading, spacing: 1) {
                            Text(item.producto.nombre)
                                .font(.footnote.weight(.medium))
                                .foregroundStyle(AppColors.texto)
                                .lineLimit(2)
                            Text(item.variante.tamano.capitalizadoLimpio)
                                .font(.caption)
                                .foregroundStyle(AppColors.gris)
                        }
                        Spacer(minLength: 8)
                        Text(item.subtotal.soles)
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(AppColors.texto)
                    }
                }
            }
            .tarjeta(padding: 14, radio: 16)
        }
    }

    private var seccionDireccion: some View {
        VStack(alignment: .leading, spacing: 8) {
            EncabezadoSeccion("Dirección de entrega")
            if cargando {
                ProgressView().frame(maxWidth: .infinity).padding(.vertical, 16)
            } else {
                if direcciones.isEmpty {
                    Text("Aún no tienes direcciones. Agrega dónde recibirás tu pedido.")
                        .font(.footnote).foregroundStyle(AppColors.gris)
                }
                ForEach(direcciones) { d in
                    DeslizarParaEliminar(radio: 14, onEliminar: { porEliminar = d }) {
                        FilaSeleccion(icono: "location.fill",
                                      titulo: d.zona,
                                      subtitulo: d.referencia,
                                      activo: d.id == seleccionadaId) {
                            seleccionadaId = d.id
                            error = nil
                        }
                    }
                    .transition(.asymmetric(
                        insertion: .opacity,
                        removal: .move(edge: .trailing).combined(with: .opacity)
                    ))
                }
                Button { mostrandoMapa = true } label: {
                    Label("Agregar dirección en el mapa", systemImage: "plus.circle.fill")
                }
                .buttonStyle(.secundario)
            }
        }
    }

    private var seccionPago: some View {
        VStack(alignment: .leading, spacing: 8) {
            EncabezadoSeccion("Método de pago")
            FilaSeleccion(icono: "qrcode", titulo: "Yape",
                          subtitulo: "Paga con QR y adjunta tu captura",
                          activo: metodo == .yape) { elegir(.yape) }
            FilaSeleccion(icono: "banknote", titulo: "Efectivo",
                          subtitulo: "Pagas al recibir tu pedido",
                          activo: metodo == .efectivo) { elegir(.efectivo) }
            FilaSeleccion(icono: "creditcard", titulo: "Tarjeta",
                          subtitulo: "Próximamente",
                          activo: false, habilitado: false) {}

            Group {
                switch metodo {
                case .yape:
                    YapeFormularioView(total: carrito.total, captura: $captura, nombre: $yapeNombre)
                case .efectivo:
                    PagaConSelector(total: carrito.total, exacto: $montoExacto, texto: $pagaConTexto)
                }
            }
            .tarjeta(padding: 14, radio: 16)
        }
    }

    private var barraInferior: some View {
        VStack(spacing: 8) {
            if let error { BannerError(error) }

            HStack(alignment: .firstTextBaseline) {
                Text("Total a pagar").font(.footnote.weight(.medium)).foregroundStyle(AppColors.gris)
                Spacer()
                Text(carrito.total.soles).font(.precio(.title2)).foregroundStyle(AppColors.primary)
            }

            if let motivo = motivoBloqueo, !enviando {
                Label(motivo, systemImage: "info.circle")
                    .font(.caption).foregroundStyle(AppColors.gris)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            Button { Task { await confirmar() } } label: {
                HStack(spacing: 8) {
                    if enviando { ProgressView() } else { Image(systemName: "checkmark.circle.fill") }
                    Text("Confirmar pedido")
                }
            }
            .buttonStyle(.primario)
            .disabled(carrito.items.isEmpty || motivoBloqueo != nil)
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
        .background(.bar)
    }

    // MARK: Lógica

    private func elegir(_ m: MetodoPago) {
        metodo = m
        error = nil
    }

    private func cargarDirecciones() async {
        cargando = true
        defer { cargando = false }
        do {
            let lista = try await DireccionesService.listar()
            direcciones = lista
            if seleccionadaId == nil { seleccionadaId = lista.first?.id }
        } catch {
            // Mostrar error real: si tiene direcciones guardadas pero no hay red, debe saberlo.
            self.error = "No pudimos cargar tus direcciones. Revisa tu conexión e inténtalo de nuevo."
        }
    }

    private func eliminarDireccion(_ d: Direccion) async {
        porEliminar = nil
        do {
            try await DireccionesService.eliminar(id: d.id)
            withAnimation(.snappy(duration: 0.3)) {
                direcciones.removeAll { $0.id == d.id }
                // Si borró la elegida, se elige la primera que quede (o ninguna)
                if seleccionadaId == d.id { seleccionadaId = direcciones.first?.id }
                error = nil
            }
            eliminadas += 1
        } catch {
            self.error = "No se pudo eliminar la dirección. \(error.localizedDescription)"
        }
    }

    private func confirmar() async {
        guard !enviando else { return }
        guard !carrito.items.isEmpty else {
            error = "Tu carrito está vacío. Agrega productos antes de confirmar."
            return
        }
        guard let dir = direcciones.first(where: { $0.id == seleccionadaId }) else {
            error = "Agrega o elige una dirección de entrega"
            return
        }

        var pagaCon: Double?
        var capturaYape: CapturaYape?
        let nombreYape = yapeNombre.trimmingCharacters(in: .whitespaces)

        switch metodo {
        case .yape:
            guard let c = captura else { error = "Adjunta la captura de tu Yape"; return }
            guard nombreYape.count >= 2 else { error = "Indica el nombre de quien yapeó"; return }
            capturaYape = c
        case .efectivo:
            if !montoExacto {
                guard let v = parsearMonto(pagaConTexto), v >= carrito.total else {
                    error = "Indica con cuánto pagarás (mínimo \(carrito.total.soles))"
                    return
                }
                pagaCon = v
            }
        }

        enviando = true
        error = nil
        defer { enviando = false }
        do {
            let pedido = try await PedidosService.crear(canal: "DELIVERY",
                                                        direccionId: dir.id,
                                                        metodoPago: metodo.rawValue,
                                                        pagaCon: pagaCon,
                                                        items: carrito.items.map(\.payload))

            // El pedido ya existe: si la subida falla, se reintenta desde el seguimiento.
            if let capturaYape {
                _ = try? await PedidosService.subirComprobante(pedido.id,
                                                               captura: capturaYape.datos,
                                                               yapeNombre: nombreYape)
            }

            carrito.vaciar()
            NotificacionesService.shared.notificarPedidoCreado(pedidoId: pedido.id,
                                                              codigo: pedido.codigo,
                                                              total: pedido.total)
            onConfirmado(pedido.id, pedido.codigo)
        } catch {
            self.error = error.localizedDescription
        }
    }
}
